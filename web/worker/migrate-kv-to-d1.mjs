#!/usr/bin/env node
// Gera SQL idempotente (INSERT ... ON CONFLICT(username) DO NOTHING) para migrar
// usuários do env (.dev.vars / process.env) e do KV legado (user:*) para o D1.
//
// Exemplos de uso (a partir da pasta web/):
//   1) Migrar admin do .dev.vars + export JSON do KV para arquivo SQL:
//      node worker/migrate-kv-to-d1.mjs --env-file .dev.vars --kv-json kv-users.json --out migrations/0002_seed_legacy.sql
//   2) Ler chaves user:* diretamente do namespace KV remoto via Wrangler:
//      node worker/migrate-kv-to-d1.mjs --from-wrangler --remote --out /tmp/migrate-users.sql
//   3) Aplicar no D1 sem apagar AUTH_KV:
//      npx wrangler d1 execute matflix-auth --remote --file=/tmp/migrate-users.sql

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,40}$/;

export function sqlQuote(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function parseEnvFile(text) {
  const vars = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

/**
 * Normalizes legacy env + KV user records into a deduplicated list ready for D1 insertion.
 * KV records override env fallback if both share the same normalized username.
 */
export function collectLegacyUsers({ env = {}, kvRecords = [] } = {}) {
  const byUsername = new Map();
  const invalid = [];

  const envUser = String(env.AUTH_USER || "").trim().toLowerCase();
  const envHash = String(env.AUTH_PASSWORD_HASH || "").trim();
  if (envUser || envHash) {
    byUsername.set(envUser, {
      username: envUser,
      name: String(env.AUTH_DISPLAY_NAME || envUser).trim() || envUser,
      role: "admin",
      status: "active",
      password_hash: envHash,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      source: "env",
    });
  }

  for (const entry of kvRecords) {
    let parsed = entry?.value ?? entry;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        invalid.push({ source: entry?.key || "kv", reason: "json_invalido" });
        continue;
      }
    }
    const keyName = typeof entry?.key === "string" && entry.key.startsWith("user:") ? entry.key.slice(5) : "";
    const username = String(parsed?.username || keyName).trim().toLowerCase();
    if (!username) {
      invalid.push({ source: entry?.key || "kv", reason: "username_ausente" });
      continue;
    }
    const createdAt =
      typeof parsed?.created_at === "string" && parsed.created_at ? parsed.created_at : new Date().toISOString();
    const updatedAt =
      typeof parsed?.updated_at === "string" && parsed.updated_at ? parsed.updated_at : createdAt;
    byUsername.set(username, {
      username,
      name: String(parsed?.name || username).trim().slice(0, 80) || username,
      role: parsed?.role === "admin" ? "admin" : "user",
      status: parsed?.disabled || parsed?.status === "disabled" ? "disabled" : "active",
      password_hash: String(parsed?.password_hash || "").trim(),
      created_at: createdAt,
      updated_at: updatedAt,
      source: "kv",
    });
  }

  const valid = [];
  for (const record of byUsername.values()) {
    if (!USERNAME_RE.test(record.username)) {
      invalid.push({ username: record.username, reason: "username_invalido" });
      continue;
    }
    if (!record.password_hash || !record.password_hash.startsWith("pbkdf2$")) {
      invalid.push({ username: record.username, reason: "password_hash_ausente_ou_invalido" });
      continue;
    }
    valid.push(record);
  }

  valid.sort((a, b) => a.username.localeCompare(b.username));
  return { valid, invalid };
}

export function buildMigrationSql(users) {
  const lines = [
    "-- Idempotent legacy KV/env -> D1 users migration",
    `-- Generated at ${new Date().toISOString()}`,
    "-- Safe to re-run: existing users in D1 are preserved (ON CONFLICT DO NOTHING).",
    "",
  ];
  for (const u of users) {
    lines.push(
      `INSERT INTO users (username, name, role, status, password_hash, session_version, created_at, updated_at, last_login_at) VALUES (${sqlQuote(u.username)}, ${sqlQuote(u.name)}, ${sqlQuote(u.role)}, ${sqlQuote(u.status)}, ${sqlQuote(u.password_hash)}, 1, ${sqlQuote(u.created_at)}, ${sqlQuote(u.updated_at)}, NULL) ON CONFLICT(username) DO NOTHING;`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function readKvFromWrangler({ remote = false, binding = "AUTH_KV" }) {
  const baseArgs = ["wrangler", "kv", "key", "list", "--binding", binding, "--prefix", "user:"];
  if (remote) baseArgs.push("--remote");
  const listRaw = execFileSync("npx", baseArgs, { encoding: "utf8" });
  const keys = JSON.parse(listRaw);
  const records = [];
  for (const item of Array.isArray(keys) ? keys : []) {
    const key = item?.name;
    if (!key) continue;
    const getArgs = ["wrangler", "kv", "key", "get", key, "--binding", binding];
    if (remote) getArgs.push("--remote");
    const value = execFileSync("npx", getArgs, { encoding: "utf8" });
    records.push({ key, value });
  }
  return records;
}

function parseCliArgs(argv) {
  const opts = {
    envFile: "",
    kvJson: "",
    out: "",
    fromWrangler: false,
    remote: false,
    binding: "AUTH_KV",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--env-file") opts.envFile = argv[++i] || "";
    else if (arg === "--kv-json") opts.kvJson = argv[++i] || "";
    else if (arg === "--out" || arg === "-o") opts.out = argv[++i] || "";
    else if (arg === "--from-wrangler") opts.fromWrangler = true;
    else if (arg === "--remote") opts.remote = true;
    else if (arg === "--binding") opts.binding = argv[++i] || "AUTH_KV";
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Uso: node worker/migrate-kv-to-d1.mjs [opções]",
        "  --env-file <path>   Arquivo .dev.vars com AUTH_USER / AUTH_DISPLAY_NAME / AUTH_PASSWORD_HASH",
        "  --kv-json <path>    JSON array de registros KV ([{ key, value }] ou objetos de usuário)",
        "  --from-wrangler     Consulta chaves user:* do KV usando `npx wrangler kv key`",
        "  --remote            Usa --remote ao consultar o KV via Wrangler",
        "  --binding <nome>    Binding do KV (padrão: AUTH_KV)",
        "  --out <path>        Grava o SQL gerado em arquivo em vez de stdout",
      ].join("\n"),
    );
    return;
  }

  const fileEnv = opts.envFile ? parseEnvFile(readFileSync(opts.envFile, "utf8")) : {};
  const mergedEnv = { ...fileEnv, ...process.env };

  let kvRecords = [];
  if (opts.kvJson) {
    const raw = JSON.parse(readFileSync(opts.kvJson, "utf8"));
    kvRecords = Array.isArray(raw) ? raw : Object.entries(raw || {}).map(([key, value]) => ({ key, value }));
  }
  if (opts.fromWrangler) {
    kvRecords = kvRecords.concat(readKvFromWrangler({ remote: opts.remote, binding: opts.binding }));
  }

  const { valid, invalid } = collectLegacyUsers({ env: mergedEnv, kvRecords });
  const sql = buildMigrationSql(valid);

  if (opts.out) {
    writeFileSync(opts.out, sql, "utf8");
    console.error(`SQL gerado em ${opts.out}: ${valid.length} usuário(s) válido(s), ${invalid.length} ignorado(s).`);
  } else {
    process.stdout.write(sql);
    console.error(`Resumo: ${valid.length} usuário(s) válido(s), ${invalid.length} ignorado(s).`);
  }
  if (invalid.length > 0) {
    console.error("Registros ignorados:", JSON.stringify(invalid));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
