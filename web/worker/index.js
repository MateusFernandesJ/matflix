// SAMFLIX backend worker: login, session cookie, key vault and authenticated API proxies.
// All third-party API keys stay on the server (Worker secrets). The browser never receives them.

const SESSION_COOKIE = "samflix_session";
// Cloudflare Workers WebCrypto supports PBKDF2 up to 100000 iterations.
const PBKDF2_ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const SESSION_TTL_SHORT = 12 * 60 * 60;
const SESSION_TTL_LONG = 30 * 24 * 60 * 60;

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

export function resetRateLimits() {
  loginFailures.clear();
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

async function createSession(env, user, name, remember) {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const ttl = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  await env.AUTH_KV.put(`session:${token}`, JSON.stringify({ user, name, exp: Date.now() + ttl * 1000 }), {
    expirationTtl: ttl,
  });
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

  const expectedUser = env.AUTH_USER || "mateus";
  const userOk = timingSafeEqual(username.toLowerCase(), expectedUser.toLowerCase());
  const passwordOk = env.AUTH_PASSWORD_HASH ? await verifyPassword(password, env.AUTH_PASSWORD_HASH) : false;

  if (!userOk || !passwordOk) {
    const current = loginFailures.get(ip) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    current.count += 1;
    loginFailures.set(ip, current);
    return jsonResponse({ error: "Usuário ou senha inválidos." }, 401);
  }

  loginFailures.delete(ip);
  const name = env.AUTH_DISPLAY_NAME || username;
  const token = await createSession(env, username, name, remember);
  const maxAge = remember ? SESSION_TTL_LONG : SESSION_TTL_SHORT;
  return jsonResponse({ user: username, name, initial: initialOf(name) }, 200, {
    "set-cookie": cookieHeader(token, maxAge, request.url),
  });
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
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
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
  if (!methodAllowed(request, ["GET", "HEAD"])) return methodNotAllowed("GET, HEAD");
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
  const timeoutMs = rest.startsWith("/stream/") ? 45000 : 15000;
  const { response, error } = await safeFetch(`${base}${rest}${url.search}`, { method: request.method, headers }, timeoutMs);
  if (error) return jsonResponse({ error: "Falha ao contatar a API de vídeo." }, 502);
  if (!response.ok) {
    return jsonResponse({ error: `API de vídeo respondeu ${response.status}.` }, response.status === 404 ? 404 : 502);
  }
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const text = await response.text();
    return new Response(request.method === "HEAD" ? null : text, {
      status: response.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
      },
    });
  }
  return streamResponse(response, request.method);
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
    return jsonResponse({ user: session.user, name: session.name, initial: initialOf(session.name || session.user) });
  }
  if (path === "/api/health") return jsonResponse({ ok: true });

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

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  try {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return await handleApi(request, env, url);
    }
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(request);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    }
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  } catch (error) {
    console.error("worker error", error);
    return jsonResponse({ error: "Erro interno." }, 500);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
