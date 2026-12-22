// Testes do worker SAMFLIX: autenticação, cookie de sessão, cofre de chaves e proxies.
// Rodar: node --test web/worker/worker.test.mjs
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, hashPassword, parseCookies, resetRateLimits, verifyPassword } from "./index.js";

const PASSWORD = "senha-de-teste-123";
let passwordHash = "";

function makeKv() {
  const store = new Map();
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

function makeEnv(overrides = {}) {
  return {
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

async function login(env, ip = "203.0.113.10", remember = true) {
  const res = await handleRequest(
    request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ username: "mateus", password: PASSWORD, remember }),
    }),
    env,
  );
  const setCookie = res.headers.get("set-cookie") || "";
  return { res, setCookie, cookie: setCookie.split(";")[0] };
}

async function authed(env, path, init = {}, ip = "203.0.113.10") {
  const { cookie } = await login(env, ip);
  return handleRequest(
    request(path, { ...init, headers: { ...(init.headers || {}), cookie } }),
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

describe("autenticação e sessão", () => {
  test("rejeita credenciais inválidas sem criar cookie", async () => {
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
    assert.equal(env.AUTH_KV.store.size, 0);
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

  test("login cria cookie HttpOnly/Secure/SameSite=Lax e sessão no KV", async () => {
    const env = makeEnv();
    const { res, setCookie } = await login(env);
    assert.equal(res.status, 200);
    assert.match(setCookie, /samflix_session=[A-Za-z0-9_-]{20,}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);
    const body = await res.json();
    assert.deepEqual(body, { user: "mateus", name: "Mateus", initial: "M", role: "admin", isAdmin: true });
    assert.equal([...env.AUTH_KV.store.keys()].filter((key) => key.startsWith("session:")).length, 1);
  });

  test("sem 'lembrar de mim' a sessão dura 12 horas", async () => {
    const env = makeEnv();
    const { setCookie } = await login(env, "203.0.113.13", false);
    assert.match(setCookie, /Max-Age=43200/);
  });

  test("/api/auth/me exige cookie de sessão válido", async () => {
    const env = makeEnv();
    const denied = await handleRequest(request("/api/auth/me"), env);
    assert.equal(denied.status, 401);

    const { cookie } = await login(env);
    const ok = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { user: "mateus", name: "Mateus", initial: "M", role: "admin", isAdmin: true });

    const fake = await handleRequest(request("/api/auth/me", { headers: { cookie: "samflix_session=invalido-invalido-invalido" } }), env);
    assert.equal(fake.status, 401);
  });

  test("logout apaga a sessão e limpa o cookie", async () => {
    const env = makeEnv();
    const { cookie } = await login(env);
    const res = await handleRequest(request("/api/auth/logout", { method: "POST", headers: { cookie } }), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("set-cookie"), /Max-Age=0/);
    const me = await handleRequest(request("/api/auth/me", { headers: { cookie } }), env);
    assert.equal(me.status, 401);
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
    assert.equal(call.url, "https://api.themoviedb.org/3/movie/550?language=pt-BR&append_to_response=external_ids&api_key=tmdb-secret-token");
    assert.ok(!call.url.includes("leak"));

    const invalid = await authed(env, "/api/tmdb/route/nao-permitida");
    assert.equal(invalid.status, 400);

    const missing = await authed(env, "/api/tmdb/search/movie?query=matrix");
    assert.equal(missing.status, 200);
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
    assert.equal((await authed(env, "/api/fanart/people/1")).status, 400);

    const omdb = await authed(env, "/api/omdb?i=tt0137523");
    assert.equal(omdb.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://www.omdbapi.com/?i=tt0137523&apikey=omdb-secret");
    assert.equal((await authed(env, "/api/omdb?i=invalido")).status, 400);

    const lookup = await authed(env, "/api/tvmaze/lookup/shows?imdb=tt0137523");
    assert.equal(lookup.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://api.tvmaze.com/lookup/shows?imdb=tt0137523");
    const episodes = await authed(env, "/api/tvmaze/shows/42/episodes");
    assert.equal(episodes.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://api.tvmaze.com/shows/42/episodes");
    assert.equal((await authed(env, "/api/tvmaze/shows/42")).status, 400);
  });

  test("API Fenix: injeta Bearer, repassa Range e não expõe a chave", async () => {
    const env = makeEnv();
    mockFetch((url, init, headers) => {
      if (url.includes("/stream/")) {
        assert.equal(headers.get("range"), "bytes=0-1023");
        return new Response(new Uint8Array(1024), {
          status: 206,
          headers: { "content-type": "video/mp4", "content-range": "bytes 0-1023/5000000", "accept-ranges": "bytes" },
        });
      }
      return new Response(JSON.stringify({ streams: [{ token: "abc" }] }), { headers: { "content-type": "application/json" } });
    });

    const streams = await authed(env, "/api/fenix/api/movies/550/streams");
    assert.equal(streams.status, 200);
    assert.equal(fetchCalls.at(-1).url, "https://fenix.example/api/movies/550/streams");
    assert.equal(fetchCalls.at(-1).headers.get("authorization"), "Bearer fenix-secret-key");
    const text = await streams.text();
    assert.ok(!text.includes("fenix-secret-key"));

    const genericStreams = await authed(env, "/api/fenix/api/content/series/abc123/streams?season=1&episode=3");
    assert.equal(genericStreams.status, 200);
    assert.equal(
      fetchCalls.at(-1).url,
      "https://fenix.example/api/content/series/abc123/streams?season=1&episode=3",
    );

    const stream = await authed(env, "/api/fenix/stream/abc", { headers: { range: "bytes=0-1023" } });
    assert.equal(stream.status, 206);
    assert.equal(stream.headers.get("content-range"), "bytes 0-1023/5000000");
    assert.equal(stream.headers.get("content-type"), "video/mp4");
    assert.equal(stream.headers.get("x-content-type-options"), "nosniff");

    assert.equal((await authed(env, "/api/fenix/..%2Fadmin")).status, 400);
    assert.equal((await authed(env, "/api/fenix/api/movies/1/streams/..%2F..%2Fadmin")).status, 400);
  });

  test("trailer: proxy autenticado com Range e validação do id", async () => {
    const env = makeEnv();
    mockFetch((url, init, headers) => {
      assert.equal(headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array(512), {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-511/99999" },
      });
    });
    const res = await authed(env, "/api/video?id=GMtQhGC38yI", { headers: { range: "bytes=0-511" } });
    assert.equal(res.status, 206);
    assert.equal(fetchCalls[0].url, "https://trailer.example/api/video?id=GMtQhGC38yI");
    assert.equal(res.headers.get("content-range"), "bytes 0-511/99999");
    assert.equal((await authed(env, "/api/video?id=curto")).status, 400);
    assert.equal((await authed(env, "/api/video?id=<script>alert(1)</script>")).status, 400);
  });

  test("sem chave configurada o proxy responde 503", async () => {
    const env = makeEnv({ TMDB_TOKEN: "", FENIX_API_KEY: "", FANART_KEY: "" });
    assert.equal((await authed(env, "/api/tmdb/trending/all/week")).status, 503);
    assert.equal((await authed(env, "/api/fenix/api/movies/1/streams")).status, 503);
    assert.equal((await authed(env, "/api/fanart/movies/550")).status, 503);
  });

  test("falha do upstream vira 502 sem vazar detalhes", async () => {
    const env = makeEnv();
    mockFetch(() => {
      throw new Error("network down com tmdb-secret-token");
    });
    const res = await authed(env, "/api/tmdb/trending/all/week");
    assert.equal(res.status, 502);
    const body = await res.text();
    assert.ok(!body.includes("tmdb-secret-token"));
  });
});

describe("admin dashboard API", () => {
  test("rotas admin retornam 401 sem autenticação", async () => {
    const env = makeEnv();
    for (const path of [
      "/api/admin/users",
      "/api/admin/sessions",
      "/api/admin/metrics/vps",
      "/api/admin/metrics/costs",
    ]) {
      assert.equal((await handleRequest(request(path), env)).status, 401);
    }
  });

  test("admin cria usuário, usuário comum loga mas recebe 403 em /api/admin/*", async () => {
    const env = makeEnv({ PBKDF2_ITERATIONS: 12000 });
    const createRes = await authed(env, "/api/admin/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "maria", password: "senha-maria-123", name: "Maria", role: "user" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.user.username, "maria");
    assert.equal(created.user.role, "user");
    assert.equal("password_hash" in created.user, false);

    // Listagem nunca expõe password_hash
    const listRes = await authed(env, "/api/admin/users");
    assert.equal(listRes.status, 200);
    const listBody = await listRes.text();
    assert.ok(!listBody.includes("password_hash"));
    assert.ok(!listBody.includes("pbkdf2$"));

    // Maria consegue logar
    const mariaLogin = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.50" },
        body: JSON.stringify({ username: "maria", password: "senha-maria-123" }),
      }),
      env,
    );
    assert.equal(mariaLogin.status, 200);
    const mariaMe = await mariaLogin.json();
    assert.equal(mariaMe.role, "user");
    assert.equal(mariaMe.isAdmin, false);
    const mariaCookie = (mariaLogin.headers.get("set-cookie") || "").split(";")[0];

    // Maria recebe 403 em endpoints admin
    for (const path of ["/api/admin/users", "/api/admin/sessions", "/api/admin/metrics/vps", "/api/admin/metrics/costs"]) {
      const denied = await handleRequest(request(path, { headers: { cookie: mariaCookie } }), env);
      assert.equal(denied.status, 403);
    }

    // Admin revoga sessão de Maria → /api/auth/me retorna 401
    const sessionsRes = await authed(env, "/api/admin/sessions");
    const sessionsData = await sessionsRes.json();
    const mariaSession = sessionsData.sessions.find((s) => s.user === "maria");
    assert.ok(mariaSession);
    const revokeRes = await authed(env, `/api/admin/sessions/${encodeURIComponent(mariaSession.token)}`, {
      method: "DELETE",
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await handleRequest(request("/api/auth/me", { headers: { cookie: mariaCookie } }), env);
    assert.equal(afterRevoke.status, 401);

    // Admin desativa Maria → login retorna 401
    const disableRes = await authed(env, "/api/admin/users/maria", { method: "DELETE" });
    assert.equal(disableRes.status, 200);
    const blockedLogin = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.51" },
        body: JSON.stringify({ username: "maria", password: "senha-maria-123" }),
      }),
      env,
    );
    assert.equal(blockedLogin.status, 401);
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
