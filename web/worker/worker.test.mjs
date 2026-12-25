// Testes do worker SAMFLIX: autenticação D1, sessão opaca, cofre de chaves, proxies e admin API.
// Rodar: node --test web/worker/worker.test.mjs
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  handleRequest,
  hashPassword,
  migrateLegacyUsersToD1,
  parseCookies,
  resetRateLimits,
  verifyPassword,
} from "./index.js";
import { buildMigrationSql, collectLegacyUsers } from "./migrate-kv-to-d1.mjs";

const PASSWORD = "senha-de-teste-123";
const INIT_SQL = readFileSync(new URL("../migrations/0001_init_auth.sql", import.meta.url), "utf8");
let passwordHash = "";

function makeKv(initialEntries = []) {
  const store = new Map(initialEntries);
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [];
      for (const name of store.keys()) {
        if (name.startsWith(prefix)) keys.push({ name });
      }
      return { keys, list_complete: true };
    },
  };
}

function makeD1(seedUsers = []) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(INIT_SQL);

  const nowIso = new Date().toISOString();
  for (const user of seedUsers) {
    sqlite
      .prepare(
        `INSERT INTO users (username, name, role, status, password_hash, session_version, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.username,
        user.name || user.username,
        user.role || "user",
        user.status || "active",
        user.password_hash || passwordHash,
        user.session_version ?? 1,
        user.created_at || nowIso,
        user.updated_at || nowIso,
        user.last_login_at || null,
      );
  }

  function wrapStatement(sql, params = []) {
    return {
      bind(...args) {
        return wrapStatement(sql, args);
      },
      async first() {
        const row = sqlite.prepare(sql).get(...params);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const results = sqlite.prepare(sql).all(...params).map((row) => ({ ...row }));
        return { results, success: true };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrapStatement(sql);
    },
  };
}

function makeEnv(overrides = {}) {
  const db =
    "DB" in overrides
      ? overrides.DB
      : makeD1([
          {
            username: "mateus",
            name: "Mateus",
            role: "admin",
            status: "active",
            password_hash: passwordHash,
          },
        ]);
  return {
    DB: db,
    AUTH_KV: makeKv(),
    ASSETS: {
      async fetch() {
        return new Response("<html>SAMFLIX</html>", { headers: { "content-type": "text/html" } });
      },
    },
    AUTH_USER: "mateus",
    AUTH_DISPLAY_NAME: "Mateus",
    AUTH_PASSWORD_HASH: passwordHash,
    TMDB_TOKEN: "tmdb-secret-token",
    FENIX_API_KEY: "fenix-secret-key",
    FENIX_BASE: "https://fenix.example",
    TRAILER_BASE: "https://trailer.example",
    FANART_KEY: "fanart-secret",
    OMDB_KEY: "omdb-secret",
    PBKDF2_ITERATIONS: 12000,
    ...overrides,
  };
}

let originalFetch = null;
let fetchCalls = [];

function mockFetch(handler) {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const headers = new Headers(init.headers || {});
    fetchCalls.push({ url, method: init.method || "GET", headers, body: init.body });
    return handler(url, init, headers);
  };
}

function request(path, init = {}) {
  return new Request(`https://app.example${path}`, init);
}

async function loginAs(env, username, password, { ip = "203.0.113.10", remember = true } = {}) {
  const res = await handleRequest(
    request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ username, password, remember }),
    }),
    env,
  );
  const setCookie = res.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  const token = cookie.includes("=") ? cookie.split("=").slice(1).join("=") : "";
  return { res, setCookie, cookie, token };
}

async function login(env, ip = "203.0.113.10", remember = true) {
  return loginAs(env, "mateus", PASSWORD, { ip, remember });
}

function adminHeaders(cookie, extra = {}) {
  return {
    cookie,
    origin: "https://app.example",
    "sec-fetch-site": "same-origin",
    ...extra,
  };
}

async function authed(env, path, init = {}, ip = "203.0.113.10") {
  const { cookie } = await login(env, ip);
  const method = (init.method || "GET").toUpperCase();
  const baseHeaders =
    path.startsWith("/api/admin/") && !["GET", "HEAD", "OPTIONS"].includes(method)
      ? adminHeaders(cookie)
      : { cookie };
  return handleRequest(
    request(path, { ...init, headers: { ...baseHeaders, ...(init.headers || {}) } }),
    env,
  );
}

beforeEach(async () => {
  resetRateLimits();
  fetchCalls = [];
  passwordHash = await hashPassword(PASSWORD, undefined, 12000);
});

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = null;
});

describe("senhas", () => {
  test("hash e verificação PBKDF2", async () => {
    assert.match(passwordHash, /^pbkdf2\$12000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.equal(await verifyPassword(PASSWORD, passwordHash), true);
    assert.equal(await verifyPassword("senha-errada", passwordHash), false);
    assert.equal(await verifyPassword(PASSWORD, "texto-invalido"), false);
    assert.equal(await verifyPassword(PASSWORD, "pbkdf2$1$a$b"), false);
  });

  test("hashes usam sal aleatório", async () => {
    const a = await hashPassword("igual", undefined, 12000);
    const b = await hashPassword("igual", undefined, 12000);
    assert.notEqual(a, b);
  });
});

describe("autenticação e sessão D1", () => {
  test("rejeita credenciais inválidas sem criar cookie ou sessão", async () => {
    const env = makeEnv();
    const res = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.11" },
        body: JSON.stringify({ username: "mateus", password: "errada" }),
      }),
      env,
    );
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("set-cookie"), null);
    const countRow = env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM sessions").get();
    assert.equal(countRow.c, 0);
  });

  test("exige usuário e senha", async () => {
    const env = makeEnv();
    const res = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.12" },
        body: JSON.stringify({ username: "mateus", password: "" }),
      }),
      env,
    );
    assert.equal(res.status, 400);
  });

  test("login funciona sem AUTH_KV (autenticação independente do KV) e armazena apenas hash do token", async () => {
    const env = makeEnv({ AUTH_KV: undefined });
    const { res, setCookie, token, cookie } = await login(env);
    assert.equal(res.status, 200);
    assert.match(setCookie, /samflix_session=[A-Za-z0-9_-]{20,}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);

    const body = await res.json();
    assert.deepEqual(body, { user: "mateus", name: "Mateus", initial: "M", role: "admin", isAdmin: true });

    const rows = env.DB.sqlite.prepare("SELECT public_id, token_hash, username FROM sessions").all();
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, token);
    assert.notEqual(rows[0].public_id, token);
    assert.equal(rows[0].username, "mateus");

    const me = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(me.status, 200);
  });

  test("sem 'lembrar de mim' a sessão dura 12 horas", async () => {
    const env = makeEnv();
    const { setCookie } = await login(env, "203.0.113.13", false);
    assert.match(setCookie, /Max-Age=43200/);
  });

  test("/api/auth/me responde 200 sem sessão e limpa sessões expiradas", async () => {
    const env = makeEnv();
    const denied = await handleRequest(request("/api/auth/me"), env);
    assert.equal(denied.status, 200);
    assert.deepEqual(await denied.json(), { user: null });

    const { cookie } = await login(env);
    const ok = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { user: "mateus", name: "Mateus", initial: "M", role: "admin", isAdmin: true });

    // Força expiração da sessão no D1
    env.DB.sqlite.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1000);
    const expired = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(expired.status, 200);
    assert.deepEqual(await expired.json(), { user: null });
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM sessions").get().c, 0);

    const fake = await handleRequest(
      request("/api/auth/me", { headers: { cookie: "samflix_session=invalido-invalido-invalido" } }),
      env,
    );
    assert.equal(fake.status, 200);
    assert.deepEqual(await fake.json(), { user: null });
  });

  test("logout apaga a sessão no D1 e limpa o cookie", async () => {
    const env = makeEnv();
    const { cookie } = await login(env);
    const res = await handleRequest(
      request("/api/auth/logout", {
        method: "POST",
        headers: adminHeaders(cookie),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM sessions").get().c, 0);

    const me = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), { user: null });
  });

  test("bloqueia força bruta após 8 falhas", async () => {
    const env = makeEnv();
    const ip = "203.0.113.14";
    for (let i = 0; i < 8; i += 1) {
      const res = await handleRequest(
        request("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ username: "mateus", password: "errada" }),
        }),
        env,
      );
      assert.equal(res.status, 401);
    }
    const blocked = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ username: "mateus", password: PASSWORD }),
      }),
      env,
    );
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "600");
  });

  test("cookies são parseados corretamente", () => {
    assert.deepEqual(parseCookies("a=1; samflix_session=abc%3D; b=2"), { a: "1", samflix_session: "abc=", b: "2" });
  });
});

describe("proteção de rotas e cabeçalhos", () => {
  test("todas as rotas de API exigem sessão", async () => {
    const env = makeEnv();
    mockFetch(() => new Response("{}"));
    for (const path of [
      "/api/tmdb/trending/all/week",
      "/api/fanart/movies/550",
      "/api/omdb?i=tt0137523",
      "/api/tvmaze/shows/1/episodes",
      "/api/video?id=abcdef12345",
      "/api/fenix/api/movies/550/streams",
    ]) {
      const res = await handleRequest(request(path), env);
      assert.equal(res.status, 401, path);
    }
    assert.equal(fetchCalls.length, 0);
  });

  test("respostas da API têm cabeçalhos de segurança", async () => {
    const env = makeEnv();
    const res = await handleRequest(request("/api/health"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("strict-transport-security"), /max-age=31536000/);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });

  test("métodos não permitidos são recusados", async () => {
    const env = makeEnv();
    const res = await handleRequest(request("/api/auth/login"), env);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  });
});

describe("proxies autenticados", () => {
  test("TMDB: injeta a chave do servidor, remove api_key do cliente e valida o caminho", async () => {
    const env = makeEnv();
    mockFetch(() => new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } }));
    const res = await authed(env, "/api/tmdb/movie/550?language=pt-BR&append_to_response=external_ids&api_key=leak");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { results: [] });
    const call = fetchCalls[0];
    assert.equal(
      call.url,
      "https://api.themoviedb.org/3/movie/550?language=pt-BR&append_to_response=external_ids&api_key=tmdb-secret-token",
    );
    assert.ok(!call.url.includes("leak"));

    const invalid = await authed(env, "/api/tmdb/route/nao-permitida");
    assert.equal(invalid.status, 400);
  });

  test("TMDB: token JWT vai no Authorization Bearer", async () => {
    const env = makeEnv({ TMDB_TOKEN: "eyJhbGciOiJIUzI1NiJ9.payload.signature" });
    mockFetch(() => new Response(JSON.stringify({ ok: true })));
    await authed(env, "/api/tmdb/trending/all/week");
    assert.equal(fetchCalls[0].headers.get("authorization"), "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature");
    assert.ok(!fetchCalls[0].url.includes("api_key="));
  });

  test("Fanart, OMDb e TVMaze usam as chaves do servidor", async () => {
    const env = makeEnv();
    mockFetch(() => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }));

    const fanart = await authed(env, "/api/fanart/movies/550");
    assert.equal(fanart.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://webservice.fanart.tv/v3/movies/550?api_key=fanart-secret");

    const omdb = await authed(env, "/api/omdb?i=tt0137523");
    assert.equal(omdb.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://www.omdbapi.com/?i=tt0137523&apikey=omdb-secret");

    const lookup = await authed(env, "/api/tvmaze/lookup/shows?imdb=tt0137523");
    assert.equal(lookup.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://api.tvmaze.com/lookup/shows?imdb=tt0137523");
  });

  test("API Fenix: injeta Bearer, repassa Range e não expõe a chave", async () => {
    const env = makeEnv();
    mockFetch((url, _init, headers) => {
      if (url.includes("/stream/")) {
        assert.equal(headers.get("range"), "bytes=0-1023");
        return new Response(new Uint8Array(1024), {
          status: 206,
          headers: { "content-type": "video/mp4", "content-range": "bytes 0-1023/5000000", "accept-ranges": "bytes" },
        });
      }
      return new Response(JSON.stringify({ streams: [{ token: "abc" }] }), {
        headers: { "content-type": "application/json" },
      });
    });

    const streams = await authed(env, "/api/fenix/api/movies/550/streams?user=spoofed");
    assert.equal(streams.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://fenix.example/api/movies/550/streams");
    assert.equal(fetchCalls.at(-1).headers.get("authorization"), "Bearer fenix-secret-key");
    assert.equal(fetchCalls.at(-1).headers.get("x-fenix-user"), "mateus");
    assert.ok(!(await streams.text()).includes("fenix-secret-key"));

    const stream = await authed(env, "/api/fenix/stream/abc", { headers: { range: "bytes=0-1023" } });
    assert.equal(stream.status, 206);
    assert.equal(stream.headers.get("content-range"), "bytes 0-1023/5000000");

    const cacheFill = await authed(env, "/api/fenix/api/cache/fill/tok123?user=attacker", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ position_seconds: 300, duration_seconds: 7200 }),
    });
    assert.equal(cacheFill.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://fenix.example/api/cache/fill/tok123");
    assert.equal(fetchCalls.at(-1).headers.get("x-fenix-user"), "mateus");

    const logs = await authed(env, "/api/admin/logs?user=mateus&content_type=movie");
    assert.equal(logs.status, 200);
    const payload = await logs.json();
    assert.ok(payload.logs.some((entry) => entry.event === "play_attempt" && entry.title === null));
    assert.ok(payload.filters.events.includes("play_attempt"));
  });

  test("trailer: proxy autenticado com Range e validação do id", async () => {
    const env = makeEnv();
    mockFetch((_url, _init, headers) => {
      assert.equal(headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array(512), {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-511/99999" },
      });
    });
    const res = await authed(env, "/api/video?id=GMtQhGC38yI", { headers: { range: "bytes=0-511" } });
    assert.equal(res.status, 206);
    assert.equal(fetchCalls[0].url, "https://trailer.example/api/video?id=GMtQhGC38yI");
  });

  test("falha do upstream vira 502 sem vazar detalhes", async () => {
    const env = makeEnv();
    mockFetch(() => {
      throw new Error("network down com tmdb-secret-token");
    });
    const res = await authed(env, "/api/tmdb/trending/all/week");
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes("tmdb-secret-token"));
  });
});

describe("admin dashboard API (D1)", () => {
  test("rotas admin retornam 401 sem autenticação e 403 para usuário comum", async () => {
    const env = makeEnv();
    for (const path of [
      "/api/admin/users",
      "/api/admin/sessions",
      "/api/admin/metrics/vps",
      "/api/admin/metrics/costs",
    ]) {
      assert.equal((await handleRequest(request(path), env)).status, 401);
    }

    const { cookie: adminCookie } = await login(env);
    const createRes = await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "maria", password: "senha-maria-123", name: "Maria", role: "user" }),
      }),
      env,
    );
    assert.equal(createRes.status, 201);

    const mariaLogin = await loginAs(env, "maria", "senha-maria-123", { ip: "203.0.113.50" });
    assert.equal(mariaLogin.res.status, 200);
    const mariaMe = await mariaLogin.res.json();
    assert.equal(mariaMe.role, "user");
    assert.equal(mariaMe.isAdmin, false);

    for (const path of ["/api/admin/users", "/api/admin/sessions", "/api/admin/metrics/vps", "/api/admin/metrics/costs"]) {
      const denied = await handleRequest(request(path, { headers: { cookie: mariaLogin.cookie } }), env);
      assert.equal(denied.status, 403);
    }
  });

  test("ausência de token bruto e hash de senha nas respostas admin", async () => {
    const env = makeEnv();
    const { cookie: adminCookie, token: adminRawToken } = await login(env);

    await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "joao", password: "senha-joao-123", name: "João", role: "user" }),
      }),
      env,
    );
    const joaoLogin = await loginAs(env, "joao", "senha-joao-123", { ip: "203.0.113.60" });

    const usersRes = await handleRequest(request("/api/admin/users", { headers: { cookie: adminCookie } }), env);
    assert.equal(usersRes.status, 200);
    const usersText = await usersRes.text();
    assert.ok(!usersText.includes("password_hash"));
    assert.ok(!usersText.includes("pbkdf2$"));
    const usersData = JSON.parse(usersText);
    const joao = usersData.users.find((u) => u.username === "joao");
    assert.equal(joao.status, "active");
    assert.equal(joao.active_sessions, 1);

    const sessionsRes = await handleRequest(request("/api/admin/sessions", { headers: { cookie: adminCookie } }), env);
    assert.equal(sessionsRes.status, 200);
    const sessionsText = await sessionsRes.text();
    assert.ok(!sessionsText.includes(adminRawToken));
    assert.ok(!sessionsText.includes(joaoLogin.token));
    assert.ok(!sessionsText.includes("token_hash"));
    assert.ok(!sessionsText.includes('"token"'));
    const sessionsData = JSON.parse(sessionsText);
    assert.ok(sessionsData.sessions.every((s) => typeof s.public_id === "string" && s.public_id.length >= 20));
  });

  test("trocar senha invalida todas as sessões do usuário imediatamente", async () => {
    const env = makeEnv();
    const { cookie: adminCookie } = await login(env);

    await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "ana", password: "senha-ana-111", name: "Ana", role: "user" }),
      }),
      env,
    );

    const s1 = await loginAs(env, "ana", "senha-ana-111", { ip: "203.0.113.71" });
    const s2 = await loginAs(env, "ana", "senha-ana-111", { ip: "203.0.113.72" });
    assert.equal((await handleRequest(request("/api/auth/me", { headers: { cookie: s1.cookie } }), env)).status, 200);

    const pwRes = await handleRequest(
      request("/api/admin/users/ana/password", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ password: "senha-ana-nova-222" }),
      }),
      env,
    );
    assert.equal(pwRes.status, 200);
    const pwData = await pwRes.json();
    assert.equal(pwData.revoked_sessions, 2);

    // Sessões antigas agora não autenticam mais (user: null)
    const revoked1 = await handleRequest(request("/api/auth/me", { headers: { cookie: s1.cookie } }), env);
    const revoked2 = await handleRequest(request("/api/auth/me", { headers: { cookie: s2.cookie } }), env);
    assert.equal(revoked1.status, 200);
    assert.equal(revoked2.status, 200);
    assert.deepEqual(await revoked1.json(), { user: null });
    assert.deepEqual(await revoked2.json(), { user: null });

    // Senha antiga falha, senha nova funciona
    const oldLogin = await loginAs(env, "ana", "senha-ana-111", { ip: "203.0.113.73" });
    assert.equal(oldLogin.res.status, 401);
    const newLogin = await loginAs(env, "ana", "senha-ana-nova-222", { ip: "203.0.113.74" });
    assert.equal(newLogin.res.status, 200);
  });

  test("desativar invalida sessões, reativação explícita restaura acesso e edição de papel funciona", async () => {
    const env = makeEnv();
    const { cookie: adminCookie } = await login(env);

    await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "lucas", password: "senha-lucas-123", name: "Lucas", role: "user" }),
      }),
      env,
    );

    const lucasLogin = await loginAs(env, "lucas", "senha-lucas-123", { ip: "203.0.113.80" });
    assert.equal(lucasLogin.res.status, 200);

    // Promove para admin e altera nome
    const promoteRes = await handleRequest(
      request("/api/admin/users/lucas", {
        method: "PATCH",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ name: "Lucas Silva", role: "admin" }),
      }),
      env,
    );
    assert.equal(promoteRes.status, 200);
    const promoted = await promoteRes.json();
    assert.equal(promoted.user.name, "Lucas Silva");
    assert.equal(promoted.user.role, "admin");

    // Rebaixa de volta para user -> revoga sessão ativa
    const demoteRes = await handleRequest(
      request("/api/admin/users/lucas", {
        method: "PATCH",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ role: "user" }),
      }),
      env,
    );
    assert.equal(demoteRes.status, 200);
    assert.equal((await demoteRes.json()).revoked_sessions, 1);
    const demotedMe = await handleRequest(request("/api/auth/me", { headers: { cookie: lucasLogin.cookie } }), env);
    assert.equal(demotedMe.status, 200);
    assert.deepEqual(await demotedMe.json(), { user: null });

    // Novo login e desativação
    const lucasLogin2 = await loginAs(env, "lucas", "senha-lucas-123", { ip: "203.0.113.81" });
    const disableRes = await handleRequest(
      request("/api/admin/users/lucas", {
        method: "PATCH",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ status: "disabled" }),
      }),
      env,
    );
    assert.equal(disableRes.status, 200);
    assert.equal((await disableRes.json()).revoked_sessions, 1);
    const disabledMe = await handleRequest(request("/api/auth/me", { headers: { cookie: lucasLogin2.cookie } }), env);
    assert.equal(disabledMe.status, 200);
    assert.deepEqual(await disabledMe.json(), { user: null });

    // Usuário desativado não consegue logar
    const blockedLogin = await loginAs(env, "lucas", "senha-lucas-123", { ip: "203.0.113.82" });
    assert.equal(blockedLogin.res.status, 401);

    // Reativação explícita via POST /reactivate
    const reactivateRes = await handleRequest(
      request("/api/admin/users/lucas/reactivate", {
        method: "POST",
        headers: adminHeaders(adminCookie),
      }),
      env,
    );
    assert.equal(reactivateRes.status, 200);
    assert.equal((await reactivateRes.json()).user.status, "active");

    const okAgain = await loginAs(env, "lucas", "senha-lucas-123", { ip: "203.0.113.83" });
    assert.equal(okAgain.res.status, 200);
  });

  test("revogação individual por public_id, revoke-all e exclusão definitiva com reautenticação", async () => {
    const env = makeEnv();
    const { cookie: adminCookie } = await login(env);

    await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "carla", password: "senha-carla-123", name: "Carla", role: "user" }),
      }),
      env,
    );

    const c1 = await loginAs(env, "carla", "senha-carla-123", { ip: "203.0.113.91" });
    const c2 = await loginAs(env, "carla", "senha-carla-123", { ip: "203.0.113.92" });
    const c3 = await loginAs(env, "carla", "senha-carla-123", { ip: "203.0.113.93" });

    const listSessions = await (
      await handleRequest(request("/api/admin/sessions", { headers: { cookie: adminCookie } }), env)
    ).json();
    const carlaSessions = listSessions.sessions.filter((s) => s.user === "carla");
    assert.equal(carlaSessions.length, 3);

    // Revoga uma sessão individual por public_id
    const revokeOne = await handleRequest(
      request(`/api/admin/sessions/${encodeURIComponent(carlaSessions[0].public_id)}`, {
        method: "DELETE",
        headers: adminHeaders(adminCookie),
      }),
      env,
    );
    assert.equal(revokeOne.status, 200);
    assert.equal((await revokeOne.json()).revoked_sessions, 1);

    // Segunda chamada com mesmo public_id retorna 404
    const revokeMissing = await handleRequest(
      request(`/api/admin/sessions/${encodeURIComponent(carlaSessions[0].public_id)}`, {
        method: "DELETE",
        headers: adminHeaders(adminCookie),
      }),
      env,
    );
    assert.equal(revokeMissing.status, 404);

    // Revoke-all encerra as 2 sessões restantes
    const revokeAll = await handleRequest(
      request("/api/admin/users/carla/sessions/revoke-all", {
        method: "POST",
        headers: adminHeaders(adminCookie),
      }),
      env,
    );
    assert.equal(revokeAll.status, 200);
    assert.equal((await revokeAll.json()).revoked_sessions, 2);
    for (const c of [c1, c2, c3]) {
      const revokedMe = await handleRequest(request("/api/auth/me", { headers: { cookie: c.cookie } }), env);
      assert.equal(revokedMe.status, 200);
      assert.deepEqual(await revokedMe.json(), { user: null });
    }

    // Novo login para verificar exclusão definitiva
    const c4 = await loginAs(env, "carla", "senha-carla-123", { ip: "203.0.113.94" });
    assert.equal(c4.res.status, 200);

    // Exclusão sem senha de admin falha
    const delNoPw = await handleRequest(
      request("/api/admin/users/carla", {
        method: "DELETE",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ confirm_username: "carla" }),
      }),
      env,
    );
    assert.equal(delNoPw.status, 400);

    // Exclusão com senha incorreta retorna 403
    const delWrongPw = await handleRequest(
      request("/api/admin/users/carla", {
        method: "DELETE",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ confirm_username: "carla", current_password: "errada" }),
      }),
      env,
    );
    assert.equal(delWrongPw.status, 403);

    // Exclusão com senha correta remove usuário e sessões
    const delOk = await handleRequest(
      request("/api/admin/users/carla", {
        method: "DELETE",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ confirm_username: "carla", current_password: PASSWORD }),
      }),
      env,
    );
    assert.equal(delOk.status, 200);
    const delBody = await delOk.json();
    assert.equal(delBody.deleted, "carla");
    assert.equal(delBody.revoked_sessions, 1);

    const deletedMe = await handleRequest(request("/api/auth/me", { headers: { cookie: c4.cookie } }), env);
    assert.equal(deletedMe.status, 200);
    assert.deepEqual(await deletedMe.json(), { user: null });
    assert.equal((await loginAs(env, "carla", "senha-carla-123", { ip: "203.0.113.95" })).res.status, 401);
  });

  test("proteção contra autoexclusão, autodesativação, autorrebaixamento e último admin", async () => {
    const env = makeEnv();
    const { cookie: adminCookie } = await login(env);

    // Não pode se desativar
    const selfDisable = await handleRequest(
      request("/api/admin/users/mateus", {
        method: "PATCH",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ status: "disabled" }),
      }),
      env,
    );
    assert.equal(selfDisable.status, 400);

    // Não pode remover o próprio papel admin
    const selfDemote = await handleRequest(
      request("/api/admin/users/mateus", {
        method: "PATCH",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ role: "user" }),
      }),
      env,
    );
    assert.equal(selfDemote.status, 400);

    // Não pode se excluir
    const selfDelete = await handleRequest(
      request("/api/admin/users/mateus", {
        method: "DELETE",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ confirm_username: "mateus", current_password: PASSWORD }),
      }),
      env,
    );
    assert.equal(selfDelete.status, 400);

    // Cria segundo admin -> segundo admin não pode desativar/excluir o único outro admin se ele for o último?
    // Primeiro: com 2 admins, mateus pode rebaixar admin2; depois com 1 admin ativo, ninguém pode remover o último admin.
    await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: adminHeaders(adminCookie, { "content-type": "application/json" }),
        body: JSON.stringify({ username: "admin2", password: "senha-admin-222", name: "Admin 2", role: "admin" }),
      }),
      env,
    );
    const admin2Login = await loginAs(env, "admin2", "senha-admin-222", { ip: "203.0.113.100" });
    assert.equal(admin2Login.res.status, 200);

    // admin2 desativa mateus (restará apenas admin2)
    const disableMateus = await handleRequest(
      request("/api/admin/users/mateus", {
        method: "PATCH",
        headers: adminHeaders(admin2Login.cookie, { "content-type": "application/json" }),
        body: JSON.stringify({ status: "disabled" }),
      }),
      env,
    );
    assert.equal(disableMateus.status, 200);

    // Agora admin2 é o único admin ativo e não pode se desativar/rebaixar/excluir
    assert.equal(
      (
        await handleRequest(
          request("/api/admin/users/admin2", {
            method: "PATCH",
            headers: adminHeaders(admin2Login.cookie, { "content-type": "application/json" }),
            body: JSON.stringify({ status: "disabled" }),
          }),
          env,
        )
      ).status,
      400,
    );
  });

  test("proteção CSRF bloqueia mutações cross-site ou sem Origin/Sec-Fetch-Site", async () => {
    const env = makeEnv();
    const { cookie: adminCookie } = await login(env);

    // Sem Origin / Sec-Fetch-Site
    const missingHeaders = await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ username: "csrf1", password: "senha-csrf-123" }),
      }),
      env,
    );
    assert.equal(missingHeaders.status, 403);

    // Origin externo
    const evilOrigin = await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ username: "csrf2", password: "senha-csrf-123" }),
      }),
      env,
    );
    assert.equal(evilOrigin.status, 403);

    // Sec-Fetch-Site cross-site mesmo com Origin igual
    const crossSite = await handleRequest(
      request("/api/admin/users", {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://app.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ username: "csrf3", password: "senha-csrf-123" }),
      }),
      env,
    );
    assert.equal(crossSite.status, 403);
  });

  test("migração idempotente KV/env para D1 preserva usuários existentes e não apaga AUTH_KV", async () => {
    const kvUserHash = await hashPassword("senha-kv-123", undefined, 12000);
    const kv = makeKv([
      [
        "user:maria",
        JSON.stringify({
          username: "maria",
          name: "Maria KV",
          role: "user",
          disabled: false,
          password_hash: kvUserHash,
          created_at: "2026-12-01T00:00:00.000Z",
        }),
      ],
      [
        "user:mateus",
        JSON.stringify({
          username: "mateus",
          name: "Mateus KV Antigo",
          role: "user",
          disabled: true,
          password_hash: kvUserHash,
        }),
      ],
      ["admin:logs", JSON.stringify([{ ts: "2026-12-20T00:00:00Z", path: "/api/health", status: 200 }])],
    ]);
    const env = makeEnv({ AUTH_KV: kv });

    // Primeira execução: insere maria, preserva mateus já existente no D1
    const firstRun = await migrateLegacyUsersToD1(env);
    assert.deepEqual(firstRun.inserted, ["maria"]);
    assert.deepEqual(firstRun.skipped_existing, ["mateus"]);
    assert.equal(firstRun.invalid.length, 0);

    // AUTH_KV permanece intacto
    assert.equal(kv.store.has("user:maria"), true);
    assert.equal(kv.store.has("admin:logs"), true);

    // Segunda execução via endpoint admin é idempotente
    const { cookie: adminCookie } = await login(env);
    const secondRes = await handleRequest(
      request("/api/admin/migration/kv-to-d1", {
        method: "POST",
        headers: adminHeaders(adminCookie),
      }),
      env,
    );
    assert.equal(secondRes.status, 200);
    const secondRun = await secondRes.json();
    assert.deepEqual(secondRun.inserted, []);
    assert.deepEqual(secondRun.skipped_existing.sort(), ["maria", "mateus"]);

    // Maria consegue logar via D1 sem depender do KV
    const mariaLogin = await loginAs(env, "maria", "senha-kv-123", { ip: "203.0.113.120" });
    assert.equal(mariaLogin.res.status, 200);

    // Helper CLI gera SQL idempotente
    const { valid } = collectLegacyUsers({
      env: { AUTH_USER: "mateus", AUTH_DISPLAY_NAME: "Mateus", AUTH_PASSWORD_HASH: passwordHash },
      kvRecords: [{ key: "user:maria", value: kv.store.get("user:maria") }],
    });
    const sql = buildMigrationSql(valid);
    assert.match(sql, /ON CONFLICT\(username\) DO NOTHING;/);
    assert.match(sql, /'maria'/);
    assert.match(sql, /'mateus'/);
  });

  test("falhas do D1 retornam 503/500 sem vazar detalhes internos", async () => {
    // D1 ausente -> 503
    const envNoDb = makeEnv({ DB: undefined });
    const loginNoDb = await login(envNoDb, "203.0.113.130");
    assert.equal(loginNoDb.res.status, 503);
    assert.ok(!(await loginNoDb.res.text()).includes("SELECT"));

    // Erro em query D1 -> 500 sem vazar SQL/secret
    const brokenDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            throw new Error("D1_ERROR: secret_internal_table_crash");
          },
          async all() {
            throw new Error("D1_ERROR: secret_internal_table_crash");
          },
          async run() {
            throw new Error("D1_ERROR: secret_internal_table_crash");
          },
        };
      },
    };
    const envBroken = makeEnv({ DB: brokenDb });
    const loginBroken = await login(envBroken, "203.0.113.131");
    assert.equal(loginBroken.res.status, 500);
    const brokenText = await loginBroken.res.text();
    assert.ok(!brokenText.includes("secret_internal_table_crash"));
    assert.ok(!brokenText.includes("D1_ERROR"));
  });

  test("proxy de métricas VPS e custos configuráveis", async () => {
    const env = makeEnv({ COST_VPS_MONTHLY: "12.5", COST_CURRENCY: "USD" });
    mockFetch((url, _init, headers) => {
      assert.equal(url, "https://trailer.example/api/video?metrics=1");
      assert.equal(headers.get("x-metrics-key"), "fenix-secret-key");
      return new Response(JSON.stringify({ host: "kora", uptime_seconds: 100, cpu_load_1m: 0.25 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const vpsRes = await authed(env, "/api/admin/metrics/vps");
    assert.equal(vpsRes.status, 200);
    const vps = await vpsRes.json();
    assert.equal(vps.host, "kora");

    const costsRes = await authed(env, "/api/admin/metrics/costs");
    assert.equal(costsRes.status, 200);
    const costs = await costsRes.json();
    assert.equal(costs.currency, "USD");
    assert.equal(costs.total_monthly, 12.5);
    assert.equal(costs.items.length, 5);
  });
});
