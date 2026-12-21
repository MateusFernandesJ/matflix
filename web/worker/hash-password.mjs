#!/usr/bin/env node
// Gera o hash PBKDF2 usado no secret AUTH_PASSWORD_HASH do worker.
// Uso: node worker/hash-password.mjs "sua-senha"
import { hashPassword } from "./index.js";

const password = process.argv[2];
if (!password) {
  console.error('Uso: node worker/hash-password.mjs "<senha>"');
  process.exit(1);
}
console.log(await hashPassword(password));
