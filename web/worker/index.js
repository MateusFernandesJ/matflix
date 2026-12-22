// SAMFLIX backend worker: login, session cookie, key vault and authenticated API proxies.
// All third-party API keys stay on the server (Worker secrets). The browser never receives them.

const SESSION_COOKIE = "samflix_session";
// Cloudflare Workers WebCrypto supports PBKDF2 up to 100000 iterations.
const PBKDF2_ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_ADMIN_REQUESTS = 60;
const ADMIN_WINDOW_MS = 60 * 1000;
const SESSION_TTL_SHORT = 12 * 60 * 60;
const SESSION_TTL_LONG = 30 * 24 * 60 * 60;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,40}$/;

const enc = new TextEncoder();

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const loginFailures = new Map();
const adminHits = new Map();

export function resetRateLimits() {
  loginFailures.clear();
  adminHits.clear();
}

function checkAdminRateLimit(request) {
  const ip = clientIp(request);
  const now = Date.now();
  const entry = adminHits.get(ip);
  if (entry && entry.resetAt > now) {
    if (entry.count >= MAX_ADMIN_REQUESTS) {
      return jsonResponse({ error: "Limite de requisições admin atingido. Aguarde um minuto." }, 429, { "retry-after": "60" });
    }
    entry.count += 1;
    return null;
  }
  adminHits.set(ip, { count: 1, resetAt: now + ADMIN_WINDOW_MS });
  return null;
}

function userKey(username) {
  return `user:${String(username || "").trim().toLowerCase()}`;
}

function isAdminSession(session, env) {
  if (!session) return false;
  if (session.role === "admin") return true;
  if (!session.role) {
    const initialAdmin = String(env.AUTH_USER || "mateus").toLowerCase();
    return String(session.user || "").toLowerCase() === initialAdmin;
  }
  return false;
}

function roleOfSession(session, env) {
  return isAdminSession(session, env) ? "admin" : "user";
}

function envAdminFallback(env) {
  const username = String(env.AUTH_USER || "mateus").trim();
  return {
    username,
    name: String(env.AUTH_DISPLAY_NAME || username).trim(),
    role: "admin",
    disabled: false,
    password_hash: env.AUTH_PASSWORD_HASH || "",
    created_at: null,
    source: "env",
  };
}

async function getUserRecord(env, username) {
  const key = userKey(username);
  const raw = await env.AUTH_KV.get(key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.username === "string") return { ...parsed, source: "kv" };
    } catch {
      // Ignore malformed KV record
    }
  }
  const fallback = envAdminFallback(env);
  if (timingSafeEqual(String(username || "").trim().toLowerCase(), fallback.username.toLowerCase())) {
    return fallback;
  }
  return null;
}

function sanitizeUser(record, activeSessions = 0) {
  return {
    username: record.username,
    name: record.name || record.username,
    role: record.role === "admin" ? "admin" : "user",
    disabled: Boolean(record.disabled),
    created_at: record.created_at || null,
    source: record.source || "kv",
    active_sessions: activeSessions,
  };
}

async function listKvKeys(kv, prefix) {
  if (typeof kv.list !== "function") return [];
  const names = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const res = await kv.list({ prefix, cursor });
    for (const key of res?.keys || []) names.push(key.name);
    if (!res || res.list_complete !== false || !res.cursor) break;
    cursor = res.cursor;
  }
  return names;
}

async function listActiveSessions(env) {
  const keys = await listKvKeys(env.AUTH_KV, "session:");
  const now = Date.now();
  const sessions = [];
  for (const key of keys) {
    const raw = await env.AUTH_KV.get(key);
    if (!raw) continue;
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data.user !== "string" || typeof data.exp !== "number" || data.exp < now) continue;
      const token = key.slice("session:".length);
      sessions.push({
        id: token.slice(0, 8),
        token,
        user: data.user,
        name: data.name || data.user,
        role: roleOfSession(data, env),
        ip: data.ip || null,
        exp: data.exp,
        created_at: data.created_at || null,
      });
    } catch {
      // Skip invalid session entries
    }
  }
  sessions.sort((a, b) => b.exp - a.exp);
  return sessions;
}

async function requireAdmin(request, env) {
  const session = await readSession(request, env);
  if (!session) return { error: jsonResponse({ error: "Não autenticado." }, 401) };
  if (!isAdminSession(session, env)) return { error: jsonResponse({ error: "Acesso restrito ao administrador." }, 403) };
  return { session };
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64(value) {
  const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  const left = typeof a === "string" ? enc.encode(a) : a;
  const right = typeof b === "string" ? enc.encode(b) : b;
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i % (left.length || 1)] ?? 0) ^ (right[i % (right.length || 1)] ?? 0);
  }
  return diff === 0;
}

async function deriveBits(password, salt, iterations, bitLength) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, bitLength);
  return new Uint8Array(bits);
}

/** Build a PBKDF2-SHA256 hash string: pbkdf2$iterations$salt$hash (base64url). */
export async function hashPassword(password, salt = crypto.getRandomValues(new Uint8Array(16)), iterations = PBKDF2_ITERATIONS) {
  const hash = await deriveBits(password, salt, iterations, 256);
  return `pbkdf2$${iterations}$${toBase64Url(salt)}$${toBase64Url(hash)}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 100000) return false;
  let salt;
  let expected;
  try {
    salt = fromBase64(parts[2]);
    expected = fromBase64(parts[3]);
  } catch {
    return false;
  }
  if (expected.length < 16) return false;
  const actual = await deriveBits(password, salt, iterations, expected.length * 8);
  return timingSafeEqual(actual, expected);
}

export function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep raw value
    }
    cookies[name] = value;
  }
  return cookies;
}

function cookieHeader(token, maxAge, url) {
  const isHttps = new URL(url).protocol === "https:";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? "; Secure" : ""}`;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function initialOf(name) {
  const first = Array.from(String(name || "").trim())[0] || "S";
  return first.toUpperCase();
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "local";
}

function methodAllowed(request, methods) {
  return methods.includes(request.method.toUpperCase());
}

function methodNotAllowed(allow) {
  return jsonResponse({ error: "Método não permitido." }, 405, { allow });
}

async function createSession(env, user, name, role, ip, remember) {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const ttl = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  const now = Date.now();
  await env.AUTH_KV.put(
    `session:${token}`,
    JSON.stringify({ user, name, role, ip: ip || null, created_at: now, exp: now + ttl * 1000 }),
    { expirationTtl: ttl },
  );
  return token;
}

export async function readSession(request, env) {
  const cookies = parseCookies(request.headers.get("cookie"));
  const token = cookies[SESSION_COOKIE];
  if (!token || token.length < 20 || token.length > 200) return null;
  const raw = await env.AUTH_KV.get(`session:${token}`);
  if (!raw) return null;
  try {
    const session = JSON.parse(raw);
    if (!session || typeof session.user !== "string" || typeof session.exp !== "number" || session.exp < Date.now()) {
      return null;
    }
    return { ...session, token };
  } catch {
    return null;
  }
}

// Wait for response headers only; the timer is cleared before the body is read,
// so long video streams are not aborted. Hanging upstreams return 502 instead of blocking.
async function safeFetch(url, init, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    return { response };
  } catch {
    clearTimeout(timer);
    return { error: true };
  }
}

async function handleLogin(request, env) {
  const ip = clientIp(request);
  const now = Date.now();
  const existing = loginFailures.get(ip);
  if (existing && existing.resetAt > now && existing.count >= MAX_LOGIN_FAILURES) {
    return jsonResponse({ error: "Muitas tentativas. Aguarde alguns minutos." }, 429, { "retry-after": "600" });
  }
  if (existing && existing.resetAt <= now) loginFailures.delete(ip);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Requisição inválida." }, 400);
  }
  const username = typeof body?.username === "string" ? body.username.trim().slice(0, 120) : "";
  const password = typeof body?.password === "string" ? body.password.slice(0, 200) : "";
  const remember = body?.remember === true;
  if (!username || !password) return jsonResponse({ error: "Informe usuário e senha." }, 400);

  const record = await getUserRecord(env, username);
  const passwordOk =
    record && !record.disabled && record.password_hash
      ? await verifyPassword(password, record.password_hash)
      : false;

  if (!record || record.disabled || !passwordOk) {
    const current = loginFailures.get(ip) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    current.count += 1;
    loginFailures.set(ip, current);
    return jsonResponse({ error: "Usuário ou senha inválidos." }, 401);
  }

  loginFailures.delete(ip);
  const resolvedUser = record.username;
  const name = record.name || resolvedUser;
  const role = record.role === "admin" ? "admin" : "user";
  const token = await createSession(env, resolvedUser, name, role, ip, remember);
  const maxAge = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  return jsonResponse(
    { user: resolvedUser, name, initial: initialOf(name), role, isAdmin: role === "admin" },
    200,
    { "set-cookie": cookieHeader(token, maxAge, request.url) },
  );
}

async function handleLogout(request, env) {
  const cookies = parseCookies(request.headers.get("cookie"));
  const token = cookies[SESSION_COOKIE];
  if (token) await env.AUTH_KV.delete(`session:${token}`);
  return jsonResponse({ ok: true }, 200, { "set-cookie": cookieHeader("", 0, request.url) });
}

const TMDB_PATH = /^\/(search|trending|discover|movie|tv|person|genre|configuration|find|collection|review|network|keyword|keywords|watch\/providers)(\/[A-Za-z0-9_-]+)*\/?$/;
const IMDB_ID = /^tt\d{5,10}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

async function proxyTmdb(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
  if (!env.TMDB_TOKEN) return jsonResponse({ error: "TMDB não configurado." }, 503);
  const path = url.pathname.slice("/api/tmdb".length) || "/";
  if (!TMDB_PATH.test(path) || path.includes("..")) return jsonResponse({ error: "Caminho inválido." }, 400);

  const token = String(env.TMDB_TOKEN).trim();
  const qs = new URLSearchParams(url.search);
  qs.delete("api_key");
  const headers = { accept: "application/json" };
  if (token.includes(".")) headers.Authorization = `Bearer ${token}`;
  else qs.set("api_key", token);
  const target = `https://api.themoviedb.org/3${path}${qs.toString() ? `?${qs}` : ""}`;
  const { response, error } = await safeFetch(target, { method: request.method, headers }, 15000);
  if (error) return jsonResponse({ error: "Falha ao contatar o TMDB." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `TMDB respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  }
  const text = await response.text();
  return new Response(request.method === "HEAD" ? null : text, {
    status: response.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, max-age=60",
      ...SECURITY_HEADERS,
    },
  });
}

async function proxyFanart(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
  if (!env.FANART_KEY) return jsonResponse({ error: "Fanart não configurado." }, 503);
  const path = url.pathname.slice("/api/fanart".length);
  if (!/^\/(movies|tv)\/\d+$/.test(path)) return jsonResponse({ error: "Caminho inválido." }, 400);
  const target = `https://webservice.fanart.tv/v3${path}?api_key=${encodeURIComponent(String(env.FANART_KEY).trim())}`;
  const { response, error } = await safeFetch(target, { method: request.method, headers: { accept: "application/json" } });
  if (error) return jsonResponse({ error: "Falha ao contatar o Fanart." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `Fanart respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  }
  const text = await response.text();
  return new Response(request.method === "HEAD" ? null : text, {
    status: response.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, max-age=3600",
      ...SECURITY_HEADERS,
    },
  });
}

async function proxyOmdb(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
  if (!env.OMDB_KEY) return jsonResponse({ error: "OMDb não configurado." }, 503);
  const imdbId = url.searchParams.get("i") || "";
  if (!IMDB_ID.test(imdbId)) return jsonResponse({ error: "Parâmetro inválido." }, 400);
  const target = `https://www.omdbapi.com/?i=${encodeURIComponent(imdbId)}&apikey=${encodeURIComponent(String(env.OMDB_KEY).trim())}`;
  const { response, error } = await safeFetch(target, { method: request.method, headers: { accept: "application/json" } });
  if (error) return jsonResponse({ error: "Falha ao contatar o OMDb." }, 502);
  if (!response.ok) return jsonResponse({ error: `OMDb respondeu ${response.status}.` }, 502);
  const text = await response.text();
  return new Response(request.method === "HEAD" ? null : text, {
    status: response.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, max-age=3600",
      ...SECURITY_HEADERS,
    },
  });
}

async function proxyTvmaze(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
  const path = url.pathname.slice("/api/tvmaze".length);
  let target = "";
  if (path === "/lookup/shows") {
    const imdbId = url.searchParams.get("imdb") || "";
    if (!IMDB_ID.test(imdbId)) return jsonResponse({ error: "Parâmetro inválido." }, 400);
    target = `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`;
  } else if (/^\/shows\/\d+\/episodes$/.test(path)) {
    target = `https://api.tvmaze.com${path}`;
  } else {
    return jsonResponse({ error: "Caminho inválido." }, 400);
  }
  const { response, error } = await safeFetch(target, { method: request.method, headers: { accept: "application/json" } });
  if (error) return jsonResponse({ error: "Falha ao contatar o TVMaze." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `TVMaze respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  }
  const text = await response.text();
  return new Response(request.method === "HEAD" ? null : text, {
    status: response.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, max-age=3600",
      ...SECURITY_HEADERS,
    },
  });
}

function streamResponse(upstream, method) {
  const headers = new Headers();
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "x-cache-status"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("cache-control")) headers.set("cache-control", "private, max-age=3600");
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
}

async function proxyTrailer(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
  const id = url.searchParams.get("id") || "";
  if (!VIDEO_ID.test(id)) return jsonResponse({ error: "Parâmetro inválido." }, 400);
  const base = String(env.TRAILER_BASE || "https://api.ascenda.digital").replace(/\/$/, "");
  const endpoint = url.pathname === "/api/thumb" ? "/api/thumb" : "/api/video";
  const headers = {};
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  const { response, error } = await safeFetch(
    `${base}${endpoint}?id=${encodeURIComponent(id)}`,
    { method: request.method, headers },
    45000,
  );
  if (error) return jsonResponse({ error: "Falha ao contatar o servidor de trailers." }, 502);
  if (!response.ok) return jsonResponse({ error: `Trailer respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  return streamResponse(response, request.method);
}

async function proxyFenix(request, env, url) {
  if (!methodAllowed(request, ["GET", "HEAD", "POST"])) return methodNotAllowed("GET, HEAD, POST");
  if (!env.FENIX_API_KEY) return jsonResponse({ error: "API de vídeo não configurada." }, 503);
  const rest = url.pathname.slice("/api/fenix".length) || "/";
  if (!rest.startsWith("/") || rest.includes("..") || !/^\/[A-Za-z0-9/_.-]*$/.test(rest)) {
    return jsonResponse({ error: "Caminho inválido." }, 400);
  }
  const base = String(env.FENIX_BASE || "https://api.ascenda.digital").replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${String(env.FENIX_API_KEY).trim()}`,
    accept: request.headers.get("accept") || "*/*",
  };
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  const contentType = request.headers.get("content-type");
  if (contentType && request.method !== "GET" && request.method !== "HEAD") {
    headers["content-type"] = contentType;
  }
  const timeoutMs = rest.startsWith("/stream/") ? 45000 : 15000;
  const fetchInit = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") {
    fetchInit.body = request.body;
  }
  const { response, error } = await safeFetch(`${base}${rest}${url.search}`, fetchInit, timeoutMs);
  if (error) return jsonResponse({ error: "Falha ao contatar a API de vídeo." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `API de vídeo respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  }
  const upstreamContentType = response.headers.get("content-type") || "";
  const cacheStatus = response.headers.get("x-cache-status");
  if (upstreamContentType.includes("application/json")) {
    const text = await response.text();
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    };
    if (cacheStatus) headers["x-cache-status"] = cacheStatus;
    return new Response(request.method === "HEAD" ? null : text, {
      status: response.status,
      headers,
    });
  }
  return streamResponse(response, request.method, cacheStatus);
}

function parseCost(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function handleAdminUsersList(env) {
  const sessions = await listActiveSessions(env);
  const sessionCounts = new Map();
  for (const s of sessions) {
    const key = String(s.user || "").toLowerCase();
    sessionCounts.set(key, (sessionCounts.get(key) || 0) + 1);
  }

  const keys = await listKvKeys(env.AUTH_KV, "user:");
  const users = [];
  const seen = new Set();

  for (const key of keys) {
    const raw = await env.AUTH_KV.get(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.username !== "string") continue;
      const lower = parsed.username.toLowerCase();
      seen.add(lower);
      users.push(sanitizeUser({ ...parsed, source: "kv" }, sessionCounts.get(lower) || 0));
    } catch {
      // Skip malformed entries
    }
  }

  const fallback = envAdminFallback(env);
  if (!seen.has(fallback.username.toLowerCase())) {
    users.unshift(sanitizeUser(fallback, sessionCounts.get(fallback.username.toLowerCase()) || 0));
  }

  users.sort((a, b) => (a.role === b.role ? a.username.localeCompare(b.username) : a.role === "admin" ? -1 : 1));
  return jsonResponse({ users });
}

async function handleAdminUsersCreate(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Requisição inválida." }, 400);
  }

  const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : username;
  const role = body?.role === "admin" ? "admin" : "user";

  if (!USERNAME_RE.test(username)) {
    return jsonResponse({ error: "Usuário deve ter 3-40 caracteres (letras, números, . _ -)." }, 400);
  }
  if (password.length < 6 || password.length > 200) {
    return jsonResponse({ error: "Senha deve ter entre 6 e 200 caracteres." }, 400);
  }

  const existing = await getUserRecord(env, username);
  if (existing) return jsonResponse({ error: "Usuário já existe." }, 409);

  const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
  const safeIterations = Number.isInteger(iterations) && iterations >= 10000 && iterations <= 100000 ? iterations : PBKDF2_ITERATIONS;
  const passwordHash = await hashPassword(password, undefined, safeIterations);
  const record = {
    username,
    name,
    role,
    disabled: false,
    password_hash: passwordHash,
    created_at: new Date().toISOString(),
  };

  await env.AUTH_KV.put(userKey(username), JSON.stringify(record));
  return jsonResponse({ user: sanitizeUser({ ...record, source: "kv" }, 0) }, 201);
}

async function handleAdminUserDisable(env, session, targetUsername) {
  const cleanTarget = decodeURIComponent(targetUsername || "").trim().toLowerCase();
  if (!cleanTarget) return jsonResponse({ error: "Usuário inválido." }, 400);
  if (cleanTarget === String(session.user || "").toLowerCase()) {
    return jsonResponse({ error: "Você não pode desativar a própria conta." }, 400);
  }

  const record = await getUserRecord(env, cleanTarget);
  if (!record) return jsonResponse({ error: "Usuário não encontrado." }, 404);

  const updated = { ...record, disabled: true, updated_at: new Date().toISOString() };
  delete updated.source;
  await env.AUTH_KV.put(userKey(cleanTarget), JSON.stringify(updated));

  // Revoke active sessions for the disabled user
  const sessions = await listActiveSessions(env);
  for (const s of sessions) {
    if (String(s.user || "").toLowerCase() === cleanTarget) {
      await env.AUTH_KV.delete(`session:${s.token}`);
    }
  }

  return jsonResponse({ ok: true, user: sanitizeUser({ ...updated, source: "kv" }, 0) });
}

async function handleAdminSessionsRevoke(env, rawToken) {
  const token = decodeURIComponent(rawToken || "").trim();
  if (!token || token.length < 20 || token.length > 200) {
    return jsonResponse({ error: "Token de sessão inválido." }, 400);
  }
  await env.AUTH_KV.delete(`session:${token}`);
  return jsonResponse({ ok: true });
}

async function handleAdminVpsMetrics(env) {
  const base = String(env.TRAILER_BASE || "https://api.ascenda.digital").replace(/\/$/, "");
  const headers = { accept: "application/json" };
  const metricsKey = String(env.METRICS_KEY || env.FENIX_API_KEY || "").trim();
  if (metricsKey) {
    headers["X-Metrics-Key"] = metricsKey;
    headers.Authorization = `Bearer ${metricsKey}`;
  }
  const { response, error } = await safeFetch(`${base}/api/video?metrics=1`, { method: "GET", headers }, 10000);
  if (error) return jsonResponse({ error: "Serviço de métricas da VPS indisponível no momento." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `Serviço de métricas respondeu ${response.status}.` }, response.status === 503 ? 503 : 502);
  }
  const text = await response.text();
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function handleAdminCosts(env) {
  const vps = parseCost(env.COST_VPS_MONTHLY);
  const cf = parseCost(env.COST_CF_MONTHLY);
  const tmdb = parseCost(env.COST_TMDB_MONTHLY);
  const fanart = parseCost(env.COST_FANART_MONTHLY);
  const omdb = parseCost(env.COST_OMDB_MONTHLY);
  const items = [
    { name: "VPS kora", monthly: vps, source: vps > 0 ? "manual" : "manual", note: env.COST_VPS_NOTE || "preencher via COST_VPS_MONTHLY" },
    { name: "Cloudflare Workers", monthly: cf, source: cf > 0 ? "manual" : "free tier", note: "100k req/dia no plano free" },
    { name: "TMDB API", monthly: tmdb, source: tmdb > 0 ? "manual" : "free", note: "Catálogo e metadados" },
    { name: "Fanart.tv", monthly: fanart, source: fanart > 0 ? "manual" : "free", note: "Logos transparentes" },
    { name: "OMDb", monthly: omdb, source: omdb > 0 ? "manual" : "free", note: "Notas IMDb" },
  ];
  const total_monthly = items.reduce((sum, item) => sum + item.monthly, 0);
  return jsonResponse({
    currency: String(env.COST_CURRENCY || "USD").toUpperCase(),
    items,
    total_monthly,
    updated_note: "Valores manuais; atualize as variáveis de ambiente COST_*_MONTHLY no Worker.",
  });
}

async function handleAdminLogs(env) {
  const raw = await env.AUTH_KV.get("admin:logs");
  let logs = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) logs = parsed;
    } catch {
      // Ignore malformed log store
    }
  }
  return jsonResponse({ logs: logs.slice().reverse() });
}

async function handleAdminLogsClear(env) {
  await env.AUTH_KV.delete("admin:logs");
  return jsonResponse({ ok: true });
}

async function handleAdminApi(request, env, url) {
  const path = url.pathname;
  const auth = await requireAdmin(request, env);
  if (auth.error) return auth.error;

  const rateLimited = checkAdminRateLimit(request);
  if (rateLimited) return rateLimited;

  if (path === "/api/admin/users") {
    if (request.method === "GET") return handleAdminUsersList(env);
    if (request.method === "POST") return handleAdminUsersCreate(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (path.startsWith("/api/admin/users/")) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    return handleAdminUserDisable(env, auth.session, path.slice("/api/admin/users/".length));
  }
  if (path === "/api/admin/sessions") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const sessions = await listActiveSessions(env);
    return jsonResponse({ sessions });
  }
  if (path.startsWith("/api/admin/sessions/")) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    return handleAdminSessionsRevoke(env, path.slice("/api/admin/sessions/".length));
  }
  if (path === "/api/admin/metrics/vps") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleAdminVpsMetrics(env);
  }
  if (path === "/api/admin/metrics/costs") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleAdminCosts(env);
  }
  if (path === "/api/admin/logs") {
    if (request.method === "GET") return handleAdminLogs(env);
    if (request.method === "DELETE") return handleAdminLogsClear(env);
    return methodNotAllowed("GET, DELETE");
  }
  return jsonResponse({ error: "Rota admin não encontrada." }, 404);
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  if (path === "/api/auth/login") {
    if (!methodAllowed(request, ["POST"])) return methodNotAllowed("POST");
    return handleLogin(request, env);
  }
  if (path === "/api/auth/logout") {
    if (!methodAllowed(request, ["POST"])) return methodNotAllowed("POST");
    return handleLogout(request, env);
  }
  if (path === "/api/auth/me") {
    if (!methodAllowed(request, ["GET"])) return methodNotAllowed("GET");
    const session = await readSession(request, env);
    if (!session) return jsonResponse({ error: "Não autenticado." }, 401);
    const role = roleOfSession(session, env);
    return jsonResponse({
      user: session.user,
      name: session.name,
      initial: initialOf(session.name || session.user),
      role,
      isAdmin: role === "admin",
    });
  }
  if (path === "/api/health") return jsonResponse({ ok: true });

  if (path === "/api/admin" || path.startsWith("/api/admin/")) {
    return handleAdminApi(request, env, url);
  }

  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: "Não autenticado." }, 401);

  if (path === "/api/tmdb" || path.startsWith("/api/tmdb/")) return proxyTmdb(request, env, url);
  if (path.startsWith("/api/fanart/")) return proxyFanart(request, env, url);
  if (path === "/api/omdb") return proxyOmdb(request, env, url);
  if (path.startsWith("/api/tvmaze/")) return proxyTvmaze(request, env, url);
  if (path === "/api/video" || path === "/api/thumb") return proxyTrailer(request, env, url);
  if (path.startsWith("/api/fenix/")) return proxyFenix(request, env, url);
  return jsonResponse({ error: "Rota não encontrada." }, 404);
}

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const startedAt = Date.now();
  let response;
  try {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      response = await handleApi(request, env, url);
    } else if (env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      response = new Response(assetResponse.body, { status: assetResponse.status, headers });
    } else {
      response = new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
    }
  } catch (error) {
    console.error("worker error", error);
    response = jsonResponse({ error: "Erro interno." }, 500);
  }

  if (url.pathname.startsWith("/api/")) {
    const cacheStatus = response.headers.get("x-cache-status");
    const entry = {
      ts: new Date().toISOString(),
      method: request.method,
      path: url.pathname + url.search,
      status: response.status,
      duration_ms: Date.now() - startedAt,
      ip: clientIp(request),
      user: null,
      cache: cacheStatus || null,
    };
    const writeLog = async () => {
      try {
        const session = await readSession(request, env);
        if (session?.user) entry.user = session.user;
      } catch {
        // Ignore session lookup failures in logging
      }
      try {
        const raw = await env.AUTH_KV.get("admin:logs");
        let logs = [];
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) logs = parsed;
          } catch {
            // Ignore malformed log store
          }
        }
        logs.push(entry);
        if (logs.length > 500) logs = logs.slice(-500);
        await env.AUTH_KV.put("admin:logs", JSON.stringify(logs));
      } catch {
        // Ignore log write failures
      }
    };
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(writeLog());
    } else {
      void writeLog();
    }
  }

  return response;
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
