// SAMFLIX backend worker: login, session cookie, key vault and authenticated API proxies.
// All third-party API keys stay on the server (Worker secrets). The browser never receives them.

const SESSION_COOKIE = "samflix_session";
// Cloudflare Workers WebCrypto supports PBKDF2 up to 100000 iterations.
const PBKDF2_ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_ADMIN_REQUESTS = 60;
const ADMIN_WINDOW_MS = 60 * 1000;
// Persist only relevant access logs and at most once per interval so the
// per-request logging never burns the KV daily write quota (1000/day free).
const LOG_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
let pendingLogs = [];
let lastLogFlushAt = 0;
let logFlushInFlight = false;
const SESSION_TTL_SHORT = 12 * 60 * 60;
const SESSION_TTL_LONG = 30 * 24 * 60 * 60;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,40}$/;
const PUBLIC_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const SESSION_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

const enc = new TextEncoder();

class D1UnavailableError extends Error {
  constructor(message = "Banco de dados D1 não configurado.") {
    super(message);
    this.name = "D1UnavailableError";
  }
}

class D1QueryError extends Error {
  constructor(message = "Erro no banco de dados de autenticação.") {
    super(message);
    this.name = "D1QueryError";
  }
}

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

function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function isAdminSession(session) {
  return Boolean(session && session.role === "admin");
}

function roleOfSession(session) {
  return isAdminSession(session) ? "admin" : "user";
}

function requireDb(env) {
  if (!env?.DB || typeof env.DB.prepare !== "function") {
    throw new D1UnavailableError();
  }
  return env.DB;
}

async function runDb(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof D1UnavailableError || error instanceof D1QueryError) throw error;
    console.error("d1 error", error instanceof Error ? error.message : String(error));
    throw new D1QueryError();
  }
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(value)));
  return toBase64Url(new Uint8Array(digest));
}

function sanitizeUser(record, activeSessions = null) {
  const status = record.status === "disabled" || record.disabled === true ? "disabled" : "active";
  const count =
    activeSessions !== null && activeSessions !== undefined
      ? Number(activeSessions) || 0
      : Number(record.active_sessions) || 0;
  return {
    username: record.username,
    name: record.name || record.username,
    role: record.role === "admin" ? "admin" : "user",
    status,
    disabled: status === "disabled",
    session_version: Number(record.session_version) || 1,
    created_at: record.created_at || null,
    updated_at: record.updated_at || null,
    last_login_at: record.last_login_at || null,
    active_sessions: count,
  };
}

function sanitizeSession(row) {
  return {
    public_id: row.public_id,
    id: row.public_id,
    user: row.username,
    name: row.name || row.username,
    role: row.role === "admin" ? "admin" : "user",
    ip: row.ip || null,
    user_agent: row.user_agent || null,
    created_at: row.created_at ?? null,
    expires_at: row.expires_at ?? null,
    exp: row.expires_at ?? null,
    last_seen_at: row.last_seen_at ?? null,
  };
}

async function getUserFromDb(db, username) {
  const clean = normalizeUsername(username);
  if (!clean) return null;
  return db
    .prepare(
      `SELECT username, name, role, status, password_hash, session_version, created_at, updated_at, last_login_at
       FROM users
       WHERE username = ?
       LIMIT 1`,
    )
    .bind(clean)
    .first();
}

async function countActiveAdmins(db) {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'")
    .first();
  return Number(row?.count || 0);
}

async function countUserActiveSessions(db, username, sessionVersion, now = Date.now()) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM sessions
       WHERE username = ? AND expires_at > ? AND session_version = ?`,
    )
    .bind(username, now, sessionVersion)
    .first();
  return Number(row?.count || 0);
}

async function pruneExpiredSessions(db, now = Date.now()) {
  await db
    .prepare(
      `DELETE FROM sessions
       WHERE expires_at <= ?
          OR NOT EXISTS (
            SELECT 1 FROM users u
            WHERE u.username = sessions.username
              AND u.status = 'active'
              AND u.session_version = sessions.session_version
          )`,
    )
    .bind(now)
    .run();
}

async function listKvKeys(kv, prefix) {
  if (!kv || typeof kv.list !== "function") return [];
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

/**
 * Idempotently migrates legacy users from AUTH_KV (`user:*`) and env (`AUTH_USER`/`AUTH_PASSWORD_HASH`)
 * into D1 `users`. Never overwrites existing D1 rows and never deletes AUTH_KV records.
 */
export async function migrateLegacyUsersToD1(env) {
  const db = requireDb(env);
  const candidates = new Map();
  const invalid = [];

  const envUser = normalizeUsername(env.AUTH_USER);
  const envHash = String(env.AUTH_PASSWORD_HASH || "").trim();
  if (envUser && envHash) {
    candidates.set(envUser, {
      username: envUser,
      name: String(env.AUTH_DISPLAY_NAME || envUser).trim() || envUser,
      role: "admin",
      status: "active",
      password_hash: envHash,
      created_at: new Date().toISOString(),
    });
  }

  if (env.AUTH_KV && typeof env.AUTH_KV.get === "function") {
    const keys = await listKvKeys(env.AUTH_KV, "user:");
    for (const key of keys) {
      const raw = await env.AUTH_KV.get(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        const uname = normalizeUsername(parsed?.username || key.slice("user:".length));
        if (!uname) continue;
        candidates.set(uname, {
          username: uname,
          name: String(parsed?.name || uname).trim() || uname,
          role: parsed?.role === "admin" ? "admin" : "user",
          status: parsed?.disabled ? "disabled" : "active",
          password_hash: String(parsed?.password_hash || "").trim(),
          created_at: typeof parsed?.created_at === "string" && parsed.created_at ? parsed.created_at : new Date().toISOString(),
          updated_at: typeof parsed?.updated_at === "string" && parsed.updated_at ? parsed.updated_at : null,
        });
      } catch {
        invalid.push({ source: key, reason: "json_invalido" });
      }
    }
  }

  const inserted = [];
  const skipped_existing = [];

  await runDb(async () => {
    for (const item of candidates.values()) {
      if (!USERNAME_RE.test(item.username)) {
        invalid.push({ username: item.username, reason: "username_invalido" });
        continue;
      }
      if (!item.password_hash || !item.password_hash.startsWith("pbkdf2$")) {
        invalid.push({ username: item.username, reason: "password_hash_ausente_ou_invalido" });
        continue;
      }
      const existing = await getUserFromDb(db, item.username);
      if (existing) {
        skipped_existing.push(item.username);
        continue;
      }
      const nowIso = new Date().toISOString();
      const createdAt = item.created_at || nowIso;
      const updatedAt = item.updated_at || createdAt;
      const res = await db
        .prepare(
          `INSERT INTO users (username, name, role, status, password_hash, session_version, created_at, updated_at, last_login_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)
           ON CONFLICT(username) DO NOTHING`,
        )
        .bind(item.username, item.name.slice(0, 80), item.role, item.status, item.password_hash, createdAt, updatedAt)
        .run();
      if ((res?.meta?.changes ?? 0) > 0) {
        inserted.push(item.username);
      } else {
        skipped_existing.push(item.username);
      }
    }
  });

  return {
    total_sources: candidates.size,
    inserted,
    skipped_existing,
    invalid,
  };
}

function validateAdminCsrf(request) {
  const reqOrigin = new URL(request.url).origin;
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin") {
    return jsonResponse({ error: "Requisição bloqueada pela proteção CSRF." }, 403);
  }
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== reqOrigin) {
        return jsonResponse({ error: "Origem não permitida (CSRF)." }, 403);
      }
      return null;
    } catch {
      return jsonResponse({ error: "Origem inválida (CSRF)." }, 403);
    }
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      if (new URL(referer).origin !== reqOrigin) {
        return jsonResponse({ error: "Referer não permitido (CSRF)." }, 403);
      }
      return null;
    } catch {
      return jsonResponse({ error: "Referer inválido (CSRF)." }, 403);
    }
  }
  if (secFetchSite === "same-origin") {
    return null;
  }
  return jsonResponse({ error: "Cabeçalho Origin ou Sec-Fetch-Site obrigatório (CSRF)." }, 403);
}

async function requireAdmin(request, env) {
  const session = await readSession(request, env);
  if (!session) return { error: jsonResponse({ error: "Não autenticado." }, 401) };
  if (!isAdminSession(session)) return { error: jsonResponse({ error: "Acesso restrito ao administrador." }, 403) };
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

async function createSession(env, user, sessionVersion, ip, userAgent, remember) {
  const db = requireDb(env);
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Base64Url(token);
  const publicId = crypto.randomUUID();
  const ttl = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  const now = Date.now();
  const expiresAt = now + ttl * 1000;
  const nowIso = new Date(now).toISOString();
  const cleanUa = userAgent ? String(userAgent).slice(0, 200) : null;

  await runDb(async () => {
    await db
      .prepare(
        `INSERT INTO sessions (public_id, token_hash, username, session_version, ip, user_agent, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(publicId, tokenHash, user, sessionVersion, ip || null, cleanUa, now, expiresAt, now)
      .run();
    await db
      .prepare("UPDATE users SET last_login_at = ? WHERE username = ?")
      .bind(nowIso, user)
      .run();
  });

  return token;
}

export async function readSession(request, env) {
  const cookies = parseCookies(request.headers.get("cookie"));
  const token = cookies[SESSION_COOKIE];
  if (!token || token.length < 20 || token.length > 200) return null;

  const db = requireDb(env);
  const tokenHash = await sha256Base64Url(token);
  const now = Date.now();

  const row = await runDb(() =>
    db
      .prepare(
        `SELECT
           s.public_id AS public_id,
           s.username AS username,
           s.session_version AS session_version,
           s.expires_at AS expires_at,
           s.created_at AS created_at,
           s.last_seen_at AS last_seen_at,
           s.ip AS ip,
           u.name AS user_name,
           u.role AS user_role,
           u.status AS user_status,
           u.session_version AS user_session_version
         FROM sessions s
         JOIN users u ON u.username = s.username
         WHERE s.token_hash = ?
         LIMIT 1`,
      )
      .bind(tokenHash)
      .first(),
  );

  if (!row) return null;

  if (
    typeof row.expires_at !== "number" ||
    row.expires_at <= now ||
    row.user_status !== "active" ||
    Number(row.session_version) !== Number(row.user_session_version)
  ) {
    try {
      await db.prepare("DELETE FROM sessions WHERE public_id = ?").bind(row.public_id).run();
    } catch {
      // Best-effort cleanup of stale/expired session
    }
    return null;
  }

  if (!row.last_seen_at || now - Number(row.last_seen_at) > SESSION_LAST_SEEN_THROTTLE_MS) {
    try {
      await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE public_id = ?").bind(now, row.public_id).run();
    } catch {
      // Non-critical telemetry update
    }
  }

  return {
    public_id: row.public_id,
    user: row.username,
    name: row.user_name || row.username,
    role: row.user_role === "admin" ? "admin" : "user",
    status: row.user_status,
    session_version: Number(row.user_session_version),
    ip: row.ip || null,
    created_at: row.created_at,
    exp: row.expires_at,
  };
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
  const username = typeof body?.username === "string" ? normalizeUsername(body.username.slice(0, 120)) : "";
  const password = typeof body?.password === "string" ? body.password.slice(0, 200) : "";
  const remember = body?.remember === true;
  if (!username || !password) return jsonResponse({ error: "Informe usuário e senha." }, 400);

  const db = requireDb(env);
  const record = await runDb(() => getUserFromDb(db, username));
  const isActive = record && record.status === "active";
  const passwordOk =
    isActive && record.password_hash
      ? await verifyPassword(password, record.password_hash)
      : false;

  if (!isActive || !passwordOk) {
    const current = loginFailures.get(ip) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    current.count += 1;
    loginFailures.set(ip, current);
    return jsonResponse({ error: "Usuário ou senha inválidos." }, 401);
  }

  loginFailures.delete(ip);
  const resolvedUser = record.username;
  const name = record.name || resolvedUser;
  const role = record.role === "admin" ? "admin" : "user";
  const token = await createSession(
    env,
    resolvedUser,
    Number(record.session_version) || 1,
    ip,
    request.headers.get("user-agent"),
    remember,
  );
  const maxAge = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  return jsonResponse(
    { user: resolvedUser, name, initial: initialOf(name), role, isAdmin: role === "admin" },
    200,
    { "set-cookie": cookieHeader(token, maxAge, request.url) },
  );
}

async function handleLogout(request, env) {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin") {
    return jsonResponse({ error: "Requisição bloqueada pela proteção CSRF." }, 403);
  }
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(request.url).origin) {
        return jsonResponse({ error: "Origem não permitida (CSRF)." }, 403);
      }
    } catch {
      return jsonResponse({ error: "Origem inválida (CSRF)." }, 403);
    }
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  const token = cookies[SESSION_COOKIE];
  if (token && token.length >= 20 && token.length <= 200) {
    const db = requireDb(env);
    const tokenHash = await sha256Base64Url(token);
    await runDb(() => db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run());
  }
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
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "x-cache-status", "content-disposition"]) {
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

async function proxyFenix(request, env, url, session) {
  if (!methodAllowed(request, ["GET", "HEAD", "POST"])) return methodNotAllowed("GET, HEAD, POST");
  if (!env.FENIX_API_KEY) return jsonResponse({ error: "API de vídeo não configurada." }, 503);
  const rest = url.pathname.slice("/api/fenix".length) || "/";
  if (!rest.startsWith("/") || rest.includes("..") || !/^\/[A-Za-z0-9/_.-]*$/.test(rest)) {
    return jsonResponse({ error: "Caminho inválido." }, 400);
  }
  const base = String(env.FENIX_BASE || "https://api.ascenda.digital").replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${String(env.FENIX_API_KEY).trim()}`,
    "X-Fenix-User": normalizeUsername(session?.user || ""),
    accept: request.headers.get("accept") || "*/*",
  };
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  const contentType = request.headers.get("content-type");
  if (contentType && request.method !== "GET" && request.method !== "HEAD") {
    headers["content-type"] = contentType;
  }
  // Never trust ?user= sent by the browser; user identity comes strictly from session cookie -> X-Fenix-User.
  const upstreamParams = new URLSearchParams(url.search);
  upstreamParams.delete("user");
  const upstreamQuery = upstreamParams.toString();
  const targetUrl = `${base}${rest}${upstreamQuery ? `?${upstreamQuery}` : ""}`;
  const timeoutMs = rest.startsWith("/stream/") || rest.startsWith("/api/cache/segment/") ? 45000 : 15000;
  const fetchInit = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") {
    fetchInit.body = request.body;
  }
  const { response, error } = await safeFetch(targetUrl, fetchInit, timeoutMs);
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
  return streamResponse(response, request.method);
}

function parseCost(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function handleAdminUsersList(env) {
  const db = requireDb(env);
  const now = Date.now();
  const rows = await runDb(async () => {
    await pruneExpiredSessions(db, now);
    const result = await db
      .prepare(
        `SELECT
           u.username, u.name, u.role, u.status, u.session_version,
           u.created_at, u.updated_at, u.last_login_at,
           COUNT(s.public_id) AS active_sessions
         FROM users u
         LEFT JOIN sessions s
           ON s.username = u.username
           AND s.expires_at > ?
           AND s.session_version = u.session_version
           AND u.status = 'active'
         GROUP BY u.username
         ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.username ASC`,
      )
      .bind(now)
      .all();
    return result?.results || [];
  });

  const users = rows.map((row) => sanitizeUser(row, Number(row.active_sessions || 0)));
  return jsonResponse({ users });
}

async function handleAdminUsersCreate(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Requisição inválida." }, 400);
  }

  const username = typeof body?.username === "string" ? normalizeUsername(body.username) : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : username;
  const role = body?.role === "admin" ? "admin" : "user";
  const status = body?.status === "disabled" ? "disabled" : "active";

  if (!USERNAME_RE.test(username)) {
    return jsonResponse({ error: "Usuário deve ter 3-40 caracteres (letras, números, . _ -)." }, 400);
  }
  if (password.length < 6 || password.length > 200) {
    return jsonResponse({ error: "Senha deve ter entre 6 e 200 caracteres." }, 400);
  }

  const db = requireDb(env);
  const existing = await runDb(() => getUserFromDb(db, username));
  if (existing) return jsonResponse({ error: "Usuário já existe." }, 409);

  const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
  const safeIterations = Number.isInteger(iterations) && iterations >= 10000 && iterations <= 100000 ? iterations : PBKDF2_ITERATIONS;
  const passwordHash = await hashPassword(password, undefined, safeIterations);
  const nowIso = new Date().toISOString();

  await runDb(() =>
    db
      .prepare(
        `INSERT INTO users (username, name, role, status, password_hash, session_version, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
      )
      .bind(username, name, role, status, passwordHash, nowIso, nowIso)
      .run(),
  );

  return jsonResponse(
    {
      user: sanitizeUser(
        {
          username,
          name,
          role,
          status,
          session_version: 1,
          created_at: nowIso,
          updated_at: nowIso,
          last_login_at: null,
        },
        0,
      ),
    },
    201,
  );
}

function decodeTargetUsername(rawTarget) {
  try {
    return normalizeUsername(decodeURIComponent(rawTarget || ""));
  } catch {
    return "";
  }
}

async function revokeAllSessionsForUser(db, userRecord, now = Date.now()) {
  const activeCount = await countUserActiveSessions(
    db,
    userRecord.username,
    Number(userRecord.session_version) || 1,
    now,
  );
  const nextVersion = (Number(userRecord.session_version) || 1) + 1;
  const nowIso = new Date(now).toISOString();

  await db
    .prepare("UPDATE users SET session_version = ?, updated_at = ? WHERE username = ?")
    .bind(nextVersion, nowIso, userRecord.username)
    .run();
  await db.prepare("DELETE FROM sessions WHERE username = ?").bind(userRecord.username).run();

  return { revoked_sessions: activeCount, nextVersion, updatedAt: nowIso };
}

async function handleAdminUserPatch(request, env, session, rawTarget, forcedPatch = null) {
  const cleanTarget = decodeTargetUsername(rawTarget);
  if (!cleanTarget || cleanTarget.includes("/")) return jsonResponse({ error: "Usuário inválido." }, 400);

  let body = forcedPatch;
  if (!body) {
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Requisição inválida." }, 400);
    }
  }
  if (!body || typeof body !== "object") return jsonResponse({ error: "Requisição inválida." }, 400);

  const db = requireDb(env);
  const existing = await runDb(() => getUserFromDb(db, cleanTarget));
  if (!existing) return jsonResponse({ error: "Usuário não encontrado." }, 404);

  let nextName = existing.name;
  let nextRole = existing.role === "admin" ? "admin" : "user";
  let nextStatus = existing.status === "disabled" ? "disabled" : "active";
  let hasChange = false;

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return jsonResponse({ error: "Nome exibido não pode ser vazio." }, 400);
    }
    nextName = body.name.trim().slice(0, 80);
    hasChange = true;
  }

  if (body.role !== undefined) {
    if (body.role !== "admin" && body.role !== "user") {
      return jsonResponse({ error: "Papel inválido. Use 'admin' ou 'user'." }, 400);
    }
    nextRole = body.role;
    hasChange = true;
  }

  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "disabled") {
      return jsonResponse({ error: "Status inválido. Use 'active' ou 'disabled'." }, 400);
    }
    nextStatus = body.status;
    hasChange = true;
  } else if (typeof body.disabled === "boolean") {
    nextStatus = body.disabled ? "disabled" : "active";
    hasChange = true;
  }

  if (!hasChange) return jsonResponse({ error: "Nenhuma alteração informada." }, 400);

  const isSelf = cleanTarget === normalizeUsername(session.user);
  if (isSelf && nextStatus === "disabled") {
    return jsonResponse({ error: "Você não pode desativar a própria conta." }, 400);
  }
  if (isSelf && nextRole !== "admin") {
    return jsonResponse({ error: "Você não pode remover o próprio papel de administrador." }, 400);
  }

  const wasActiveAdmin = existing.role === "admin" && existing.status === "active";
  const willStopBeingActiveAdmin = nextStatus !== "active" || nextRole !== "admin";
  if (wasActiveAdmin && willStopBeingActiveAdmin) {
    const adminCount = await runDb(() => countActiveAdmins(db));
    if (adminCount <= 1) {
      return jsonResponse({ error: "Não é possível desativar ou rebaixar o último administrador ativo." }, 400);
    }
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const shouldRevokeSessions =
    (existing.status !== "disabled" && nextStatus === "disabled") ||
    (existing.role === "admin" && nextRole !== "admin");

  let revokedSessions = 0;
  let nextVersion = Number(existing.session_version) || 1;
  let activeSessions = 0;

  await runDb(async () => {
    if (shouldRevokeSessions) {
      revokedSessions = await countUserActiveSessions(db, cleanTarget, nextVersion, now);
      nextVersion += 1;
    }
    await db
      .prepare(
        `UPDATE users
         SET name = ?, role = ?, status = ?, session_version = ?, updated_at = ?
         WHERE username = ?`,
      )
      .bind(nextName, nextRole, nextStatus, nextVersion, nowIso, cleanTarget)
      .run();
    if (shouldRevokeSessions) {
      await db.prepare("DELETE FROM sessions WHERE username = ?").bind(cleanTarget).run();
    } else if (nextStatus === "active") {
      activeSessions = await countUserActiveSessions(db, cleanTarget, nextVersion, now);
    }
  });

  return jsonResponse({
    ok: true,
    revoked_sessions: revokedSessions,
    user: sanitizeUser(
      {
        ...existing,
        name: nextName,
        role: nextRole,
        status: nextStatus,
        session_version: nextVersion,
        updated_at: nowIso,
      },
      activeSessions,
    ),
  });
}

async function handleAdminUserPassword(request, env, rawTarget) {
  const cleanTarget = decodeTargetUsername(rawTarget);
  if (!cleanTarget || cleanTarget.includes("/")) return jsonResponse({ error: "Usuário inválido." }, 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Requisição inválida." }, 400);
  }

  const password =
    typeof body?.password === "string"
      ? body.password
      : typeof body?.new_password === "string"
        ? body.new_password
        : "";
  if (password.length < 6 || password.length > 200) {
    return jsonResponse({ error: "Senha deve ter entre 6 e 200 caracteres." }, 400);
  }

  const db = requireDb(env);
  const existing = await runDb(() => getUserFromDb(db, cleanTarget));
  if (!existing) return jsonResponse({ error: "Usuário não encontrado." }, 404);

  const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
  const safeIterations = Number.isInteger(iterations) && iterations >= 10000 && iterations <= 100000 ? iterations : PBKDF2_ITERATIONS;
  const passwordHash = await hashPassword(password, undefined, safeIterations);

  const now = Date.now();
  const { revoked_sessions, nextVersion, updatedAt } = await runDb(async () => {
    const activeCount = await countUserActiveSessions(db, cleanTarget, Number(existing.session_version) || 1, now);
    const nextVer = (Number(existing.session_version) || 1) + 1;
    const nowIso = new Date(now).toISOString();
    await db
      .prepare("UPDATE users SET password_hash = ?, session_version = ?, updated_at = ? WHERE username = ?")
      .bind(passwordHash, nextVer, nowIso, cleanTarget)
      .run();
    await db.prepare("DELETE FROM sessions WHERE username = ?").bind(cleanTarget).run();
    return { revoked_sessions: activeCount, nextVersion: nextVer, updatedAt: nowIso };
  });

  return jsonResponse({
    ok: true,
    revoked_sessions,
    user: sanitizeUser(
      {
        ...existing,
        session_version: nextVersion,
        updated_at: updatedAt,
      },
      0,
    ),
  });
}

async function handleAdminUserDelete(request, env, session, rawTarget) {
  const cleanTarget = decodeTargetUsername(rawTarget);
  if (!cleanTarget || cleanTarget.includes("/")) return jsonResponse({ error: "Usuário inválido." }, 400);

  if (cleanTarget === normalizeUsername(session.user)) {
    return jsonResponse({ error: "Você não pode excluir a própria conta." }, 400);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Confirme a exclusão informando sua senha de administrador." }, 400);
  }

  const currentPassword = typeof body?.current_password === "string" ? body.current_password : "";
  if (!currentPassword) {
    return jsonResponse({ error: "Informe sua senha atual de administrador para confirmar a exclusão." }, 400);
  }
  if (typeof body?.confirm_username === "string" && normalizeUsername(body.confirm_username) !== cleanTarget) {
    return jsonResponse({ error: "Confirmação de usuário não confere." }, 400);
  }

  const db = requireDb(env);
  const existing = await runDb(() => getUserFromDb(db, cleanTarget));
  if (!existing) return jsonResponse({ error: "Usuário não encontrado." }, 404);

  if (existing.role === "admin" && existing.status === "active") {
    const adminCount = await runDb(() => countActiveAdmins(db));
    if (adminCount <= 1) {
      return jsonResponse({ error: "Não é possível excluir o último administrador ativo." }, 400);
    }
  }

  const actingAdmin = await runDb(() => getUserFromDb(db, session.user));
  if (!actingAdmin || actingAdmin.status !== "active" || actingAdmin.role !== "admin") {
    return jsonResponse({ error: "Administrador atual inválido." }, 403);
  }
  const reauthOk = await verifyPassword(currentPassword, actingAdmin.password_hash);
  if (!reauthOk) {
    return jsonResponse({ error: "Senha de administrador incorreta." }, 403);
  }

  const now = Date.now();
  const revoked_sessions = await runDb(async () => {
    const activeCount = await countUserActiveSessions(
      db,
      cleanTarget,
      Number(existing.session_version) || 1,
      now,
    );
    await db.prepare("DELETE FROM sessions WHERE username = ?").bind(cleanTarget).run();
    await db.prepare("DELETE FROM users WHERE username = ?").bind(cleanTarget).run();
    return activeCount;
  });

  return jsonResponse({ ok: true, deleted: cleanTarget, revoked_sessions });
}

async function handleAdminUserRevokeAllSessions(env, rawTarget) {
  const cleanTarget = decodeTargetUsername(rawTarget);
  if (!cleanTarget || cleanTarget.includes("/")) return jsonResponse({ error: "Usuário inválido." }, 400);

  const db = requireDb(env);
  const existing = await runDb(() => getUserFromDb(db, cleanTarget));
  if (!existing) return jsonResponse({ error: "Usuário não encontrado." }, 404);

  const { revoked_sessions } = await runDb(() => revokeAllSessionsForUser(db, existing, Date.now()));
  return jsonResponse({ ok: true, username: cleanTarget, revoked_sessions });
}

async function handleAdminSessionsList(env) {
  const db = requireDb(env);
  const now = Date.now();
  const rows = await runDb(async () => {
    await pruneExpiredSessions(db, now);
    const result = await db
      .prepare(
        `SELECT
           s.public_id, s.username, s.ip, s.user_agent, s.created_at, s.expires_at, s.last_seen_at,
           u.name, u.role
         FROM sessions s
         JOIN users u ON u.username = s.username
         WHERE s.expires_at > ?
           AND u.status = 'active'
           AND s.session_version = u.session_version
         ORDER BY s.created_at DESC`,
      )
      .bind(now)
      .all();
    return result?.results || [];
  });

  return jsonResponse({ sessions: rows.map(sanitizeSession) });
}

async function handleAdminSessionRevoke(env, rawPublicId) {
  let publicId = "";
  try {
    publicId = decodeURIComponent(rawPublicId || "").trim();
  } catch {
    publicId = "";
  }
  if (!PUBLIC_ID_RE.test(publicId)) {
    return jsonResponse({ error: "Identificador de sessão inválido." }, 400);
  }
  const db = requireDb(env);
  const res = await runDb(() => db.prepare("DELETE FROM sessions WHERE public_id = ?").bind(publicId).run());
  if ((res?.meta?.changes ?? 0) === 0) {
    return jsonResponse({ error: "Sessão não encontrada." }, 404);
  }
  return jsonResponse({ ok: true, public_id: publicId, revoked_sessions: 1 });
}

async function handleAdminMigrateKvToD1(env) {
  const report = await migrateLegacyUsersToD1(env);
  return jsonResponse({ ok: true, ...report });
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

function logText(entry) {
  return [entry.event, entry.provider, entry.content_type, entry.title, entry.user, entry.query, entry.detail, entry.path]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function filterAdminLogs(logs, url) {
  const params = url.searchParams;
  const user = (params.get("user") || "").trim().toLowerCase();
  const event = (params.get("event") || "").trim().toLowerCase();
  const provider = (params.get("provider") || "").trim().toLowerCase();
  const contentType = (params.get("content_type") || "").trim().toLowerCase();
  const level = (params.get("level") || "").trim().toLowerCase();
  const text = (params.get("q") || "").trim().toLowerCase();
  const filtered = logs.filter((entry) => {
    if (user && String(entry.user || entry.user_hash || "").toLowerCase() !== user) return false;
    if (event && String(entry.event || "").toLowerCase() !== event) return false;
    if (provider && String(entry.provider || "").toLowerCase() !== provider) return false;
    if (contentType && String(entry.content_type || "").toLowerCase() !== contentType) return false;
    if (level && String(entry.level || "info").toLowerCase() !== level) return false;
    if (text && !logText(entry).includes(text)) return false;
    return true;
  });
  const limit = Math.min(Math.max(Number(params.get("limit") || 500), 1), 500);
  return filtered.slice(0, limit);
}

async function handleAdminLogs(env, url) {
  const raw = env.AUTH_KV ? await env.AUTH_KV.get("admin:logs") : null;
  let logs = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) logs = parsed;
    } catch {
      // Ignore malformed log store
    }
  }
  const pending = pendingLogs.slice();
  let backendLogs = [];
  if (env.FENIX_BASE && env.FENIX_API_KEY) {
    const base = String(env.FENIX_BASE).replace(/\/$/, "");
    const upstream = await safeFetch(`${base}/api/admin/logs?limit=500`, {
      method: "GET",
      headers: { Authorization: `Bearer ${String(env.FENIX_API_KEY).trim()}`, accept: "application/json" },
    });
    if (upstream.response?.ok) {
      try {
        const payload = await upstream.response.json();
        if (Array.isArray(payload.logs)) {
          backendLogs = payload.logs.map((entry) => ({
            ...entry,
            ts: entry.ts ? new Date(Number(entry.ts) * 1000).toISOString() : new Date().toISOString(),
            source: "fenixplayer",
          }));
        }
      } catch {
        // Backend log aggregation is best-effort; Worker logs remain available.
      }
    }
  }
  const seen = new Set();
  const combined = [...pending.reverse(), ...logs.slice().reverse(), ...backendLogs].filter((entry) => {
    const key = `${entry.source || "worker"}|${entry.ts}|${entry.method || ""}|${entry.path || ""}|${entry.event || ""}|${entry.user || entry.user_hash || ""}|${entry.status || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const visible = filterAdminLogs(combined, url);
  const values = (field) => [...new Set(combined.map((entry) => entry[field]).filter(Boolean))].sort();
  const users = [...new Set(combined.map((entry) => entry.user || entry.user_hash).filter(Boolean))].sort();
  return jsonResponse({
    logs: visible,
    count: visible.length,
    total: combined.length,
    filters: {
      users,
      events: values("event"),
      providers: values("provider"),
      content_types: values("content_type"),
      levels: values("level"),
    },
  });
}

async function handleAdminLogsClear(env) {
  if (env.AUTH_KV) await env.AUTH_KV.delete("admin:logs");
  return jsonResponse({ ok: true });
}

async function handleAdminApi(request, env, url) {
  const path = url.pathname;
  const auth = await requireAdmin(request, env);
  if (auth.error) return auth.error;

  const rateLimited = checkAdminRateLimit(request);
  if (rateLimited) return rateLimited;

  if (!["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) {
    const csrfError = validateAdminCsrf(request);
    if (csrfError) return csrfError;
  }

  if (path === "/api/admin/users") {
    if (request.method === "GET") return handleAdminUsersList(env);
    if (request.method === "POST") return handleAdminUsersCreate(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (path.startsWith("/api/admin/users/")) {
    const rest = path.slice("/api/admin/users/".length);
    const parts = rest.split("/");
    if (parts.length === 1) {
      if (request.method === "PATCH") return handleAdminUserPatch(request, env, auth.session, parts[0]);
      if (request.method === "DELETE") return handleAdminUserDelete(request, env, auth.session, parts[0]);
      return methodNotAllowed("PATCH, DELETE");
    }
    if (parts.length === 2 && parts[1] === "password") {
      if (request.method === "POST") return handleAdminUserPassword(request, env, parts[0]);
      return methodNotAllowed("POST");
    }
    if (parts.length === 2 && parts[1] === "reactivate") {
      if (request.method === "POST") {
        return handleAdminUserPatch(request, env, auth.session, parts[0], { status: "active" });
      }
      return methodNotAllowed("POST");
    }
    if (parts.length === 3 && parts[1] === "sessions" && parts[2] === "revoke-all") {
      if (request.method === "POST") return handleAdminUserRevokeAllSessions(env, parts[0]);
      return methodNotAllowed("POST");
    }
    return jsonResponse({ error: "Rota admin não encontrada." }, 404);
  }
  if (path === "/api/admin/sessions") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleAdminSessionsList(env);
  }
  if (path.startsWith("/api/admin/sessions/")) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    return handleAdminSessionRevoke(env, path.slice("/api/admin/sessions/".length));
  }
  if (path === "/api/admin/migration/kv-to-d1") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleAdminMigrateKvToD1(env);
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
    if (request.method === "GET") return handleAdminLogs(env, url);
    if (request.method === "DELETE") return handleAdminLogsClear(env);
    return methodNotAllowed("GET, DELETE");
  }
  return jsonResponse({ error: "Rota admin não encontrada." }, 404);
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  if (path === "/api/health") return jsonResponse({ ok: true });

  try {
    if (path === "/api/auth/login") {
      if (!methodAllowed(request, ["POST"])) return methodNotAllowed("POST");
      return await handleLogin(request, env);
    }
    if (path === "/api/auth/logout") {
      if (!methodAllowed(request, ["POST"])) return methodNotAllowed("POST");
      return await handleLogout(request, env);
    }
    if (path === "/api/auth/me") {
      if (!methodAllowed(request, ["GET"])) return methodNotAllowed("GET");
      const session = await readSession(request, env);
      // Anonymous visitors get 200 { user: null } instead of 401 so the login page
      // does not log a failed network request in the browser console.
      if (!session) return jsonResponse({ user: null }, 200);
      const role = roleOfSession(session);
      return jsonResponse({
        user: session.user,
        name: session.name,
        initial: initialOf(session.name || session.user),
        role,
        isAdmin: role === "admin",
      });
    }

    if (path === "/api/admin" || path.startsWith("/api/admin/")) {
      return await handleAdminApi(request, env, url);
    }

    const session = await readSession(request, env);
    if (!session) return jsonResponse({ error: "Não autenticado." }, 401);

    if (path === "/api/tmdb" || path.startsWith("/api/tmdb/")) return proxyTmdb(request, env, url);
    if (path.startsWith("/api/fanart/")) return proxyFanart(request, env, url);
    if (path === "/api/omdb") return proxyOmdb(request, env, url);
    if (path.startsWith("/api/tvmaze/")) return proxyTvmaze(request, env, url);
    if (path === "/api/video" || path === "/api/thumb") return proxyTrailer(request, env, url);
    if (path.startsWith("/api/fenix/")) return proxyFenix(request, env, url, session);
    return jsonResponse({ error: "Rota não encontrada." }, 404);
  } catch (error) {
    if (error instanceof D1UnavailableError) {
      return jsonResponse({ error: error.message }, 503);
    }
    if (error instanceof D1QueryError) {
      return jsonResponse({ error: error.message }, 500);
    }
    throw error;
  }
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
    const playContext = playbackLogContext(url);
    const entry = {
      ts: new Date().toISOString(),
      level: playContext?.level || (response.status >= 500 ? "error" : response.status >= 400 ? "warn" : "info"),
      event: playContext?.event || "api_request",
      method: request.method,
      path: url.pathname + url.search,
      status: response.status,
      duration_ms: Date.now() - startedAt,
      ip: clientIp(request),
      user: null,
      cache: cacheStatus || null,
      provider: playContext?.provider || null,
      content_type: playContext?.content_type || null,
      title: playContext?.title || null,
      query: playContext?.query || null,
      detail: response.status >= 400 ? `HTTP ${response.status}` : null,
    };
    if (shouldPersistLog(entry)) {
      const persistLog = async () => {
        try {
          const flushNow =
            !logFlushInFlight &&
            (entry.event === "play_attempt" || Date.now() - lastLogFlushAt >= LOG_FLUSH_INTERVAL_MS);
          if (flushNow) {
            logFlushInFlight = true;
            lastLogFlushAt = Date.now();
          }
          try {
            const session = await readSession(request, env);
            if (session?.user) entry.user = session.user;
          } catch {
            // Ignore session lookup failures in logging
          }
          pendingLogs.push(entry);
          if (pendingLogs.length > 500) pendingLogs = pendingLogs.slice(-500);
          if (flushNow) {
            try {
              await flushPendingLogs(env);
            } finally {
              logFlushInFlight = false;
            }
          }
        } catch {
          logFlushInFlight = false;
        }
      };
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(persistLog());
      } else {
        void persistLog();
      }
    }
  }

  return response;
}

function shouldPersistLog(entry) {
  const path = entry.path.split("?")[0];
  if (entry.event === "play_attempt") return true;
  if (path === "/api/admin" || path.startsWith("/api/admin/")) return true;
  if (entry.status >= 500 || entry.status === 403 || entry.status === 429) return true;
  if (path === "/api/auth/login" && entry.status === 200) return true;
  if (path === "/api/auth/logout") return true;
  return false;
}

function playbackLogContext(url) {
  const path = url.pathname;
  if (!path.includes("/streams")) return null;
  const anime = url.searchParams.get("anime") === "1" || path.includes("/anime/");
  const title = (url.searchParams.get("title") || "").trim().slice(0, 160);
  const query = new URLSearchParams();
  for (const key of ["season", "episode", "module", "lesson", "chapter", "anime", "tmdb_id", "imdb_id"]) {
    const value = url.searchParams.get(key);
    if (value) query.set(key, value.slice(0, 80));
  }
  return {
    event: "play_attempt",
    level: "info",
    provider: "fenix",
    content_type: anime ? "anime" : path.includes("/movies/") ? "movie" : "series",
    title: title || null,
    query: query.toString() || null,
  };
}

async function flushPendingLogs(env) {
  if (pendingLogs.length === 0) return;
  const batch = pendingLogs;
  pendingLogs = [];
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
    logs.push(...batch);
    if (logs.length > 500) logs = logs.slice(-500);
    await env.AUTH_KV.put("admin:logs", JSON.stringify(logs));
  } catch {
    // Ignore log write failures; never let logging break API responses
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
