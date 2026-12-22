# Autenticação e segurança — SAMFLIX

Documento para o agente responsável pelo frontend. O backend de autenticação, o cofre de chaves e os proxies já estão implementados no worker `matflix` (branch `cloudflare-worker`).

## Resumo da arquitetura

- O worker `matflix` serve o site estático (`web/dist`) e a API em `/api/*` (rota `run_worker_first = ["/api/*"]`).
- Login: `POST /api/auth/login` valida usuário/senha no banco **Cloudflare D1** (`DB`), cria uma sessão na tabela `sessions` (armazenando apenas `token_hash` SHA-256 e um `public_id` opaco) e envia o cookie `samflix_session`.
- `AUTH_KV` é mantido apenas para `admin:logs` temporariamente (e como fonte somente-leitura na migração). Nenhum login, criação, edição ou revogação de usuário/sessão depende do KV.
- O cookie é `HttpOnly; Secure; SameSite=Lax; Path=/` (sem `Secure` só em `http://localhost` para desenvolvimento local). O frontend não lê o cookie; ele é enviado automaticamente nas requisições ao mesmo domínio.
- Todas as chaves de terceiros ficam em Worker secrets no servidor. O navegador nunca recebe chaves. O frontend deve parar de usar `VITE_API_KEY`, `VITE_TMDB_TOKEN`, `VITE_FANART_KEY`, `VITE_OMDB_KEY` e `localStorage["samflix:settings"]`.
- Todas as rotas `/api/*` (menos `login`, `logout`, `me` e `health`) exigem sessão válida.

Arquivos do backend:

| Arquivo | Função |
| --- | --- |
| `web/worker/index.js` | Worker: login, sessão D1, CSRF/rate-limit, cofre de chaves, proxies e cabeçalhos de segurança |
| `web/migrations/0001_init_auth.sql` | Schema D1 (`users` e `sessions` com `session_version` e `token_hash`) |
| `web/worker/migrate-kv-to-d1.mjs` | Script idempotente para gerar SQL de migração KV/env → D1 |
| `web/worker/hash-password.mjs` | Gera o hash PBKDF2 para senhas iniciais ou `AUTH_PASSWORD_HASH` |
| `web/worker/worker.test.mjs` | Testes automatizados do worker (29 testes com D1 SQLite em memória) |
| `web/worker/.dev.vars.example` | Exemplo de variáveis para `wrangler dev` local |
| `web/wrangler.toml` | Configuração do worker, assets, D1 (`DB`) e KV (`AUTH_KV` para logs) |
| `web/public/_headers` | Cabeçalhos de segurança do site estático |

## Autenticação

### Credenciais

- Usuário: `mateus` (variável `AUTH_USER`; comparação sem diferenciar maiúsculas).
- Nome exibido: `Mateus` (variável `AUTH_DISPLAY_NAME`).
- Senha: definida pelo hash no secret `AUTH_PASSWORD_HASH` (não fica no repositório). Use PBKDF2-SHA256 com 100.000 iterações (limite máximo do WebCrypto do Cloudflare Workers; acima disso o login retorna 500). Gere outro hash com `node web/worker/hash-password.mjs "nova-senha"` e rode `wrangler secret put AUTH_PASSWORD_HASH`. O formato é `pbkdf2$iteracoes$salt$hash` (salt/hash em base64url).

### `POST /api/auth/login`

Requisição:

```http
POST /api/auth/login
Content-Type: application/json

{ "username": "mateus", "password": "sua-senha", "remember": true }
```

- `remember: true` → sessão de 30 dias (`Max-Age=2592000`).
- `remember: false` ou ausente → sessão de 12 horas (`Max-Age=43200`).
- Resposta de sucesso `200`:

```json
{ "user": "mateus", "name": "Mateus", "initial": "M" }
```

- Cabeçalho `Set-Cookie: samflix_session=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure`.
- Erros: `400` (usuário/senha vazios ou JSON inválido), `401` (credenciais inválidas, mensagem genérica), `429` (8 falhas em 10 minutos por IP, com `Retry-After: 600`), `405` (método errado).
- Use `credentials: "same-origin"` (ou padrão do navegador) para o cookie ser enviado e guardado.

### `GET /api/auth/me`

- Com sessão válida → `200`:

```json
{ "user": "mateus", "name": "Mateus", "initial": "M" }
```

- Sem sessão, cookie inválido ou sessão expirada → `401` `{ "error": "Não autenticado." }`.
- Use no carregamento do app para decidir entre a tela de login e o app. Ao recarregar a página, o cookie mantém o usuário logado.

### `POST /api/auth/logout`

- Apaga a sessão no KV e responde `200` `{ "ok": true }` com `Set-Cookie` expirando o cookie (`Max-Age=0`).
- Depois do logout, o frontend deve voltar para a tela de login e limpar estados em memória.

### Fluxo recomendado no frontend

1. No carregamento, chamar `fetch("/api/auth/me")`.
   - `200` → mostrar o app (usuário logado).
   - `401` → mostrar a tela de login estilo Netflix (identidade SAMFLIX: logo `logo.svg`, fundo escuro/cinematográfico, card de login, campos Usuário/Senha, checkbox "Lembrar de mim", botão vermelho "Entrar", mensagem de erro, link "Esqueci a senha" não precisa existir).
2. No envio do login, chamar `POST /api/auth/login` com `{ username, password, remember }`. Em sucesso, guardar `user`, `name` e `initial` em estado (o cookie já foi salvo) e carregar o catálogo. Em `401`/`429`, mostrar a mensagem de erro retornada sem revelar qual campo errou.
3. Exibir o nome/avatar (`initial`) no menu de perfil e adicionar uma opção "Sair da conta".
4. Se alguma chamada protegida retornar `401`, voltar para a tela de login.
5. A tela de login deve funcionar sem chamar APIs externas; use apenas assets locais (`/logo.svg`, `/icon.svg`, CSS).
6. Remover a tela de configurações de chaves: não pedir mais API base, token TMDB, chave Fenix, Fanart, OMDb ou TVMaze. A seção de configurações pode mostrar a conta logada, "Limpar cache" e "Sair da conta".

## Proxies de API (todos exigem cookie de sessão)

O frontend deve chamar apenas caminhos no próprio domínio (mesma origem). As chaves são injetadas no servidor.

| Uso no frontend | Endpoint no worker | Upstream | Observações |
| --- | --- | --- | --- |
| Catálogo TMDB | `GET /api/tmdb/<caminho>?<query>` | `https://api.themoviedb.org/3/<caminho>` | Ex.: `/api/tmdb/trending/all/week`, `/api/tmdb/search/multi?query=matrix&include_adult=false`, `/api/tmdb/movie/550?language=pt-BR&append_to_response=external_ids`. Caminhos permitidos: `search`, `trending`, `discover`, `movie`, `tv`, `person`, `genre`, `configuration`, `find`, `collection`, `review`, `network`, `keyword`, `keywords`, `watch/providers`. O worker remove `api_key` enviado pelo cliente e injeta o token do servidor. |
| Logos Fanart.tv | `GET /api/fanart/movies/<tmdbId>` ou `/api/fanart/tv/<tvdbId>` | `https://webservice.fanart.tv/v3/...` | A chave vai no servidor. Sem `FANART_KEY` configurada responde `503` (frontend deve tratar como "sem logo"). |
| Nota IMDb (OMDb) | `GET /api/omdb?i=tt0137523` | `https://www.omdbapi.com/?i=...` | A chave vai no servidor. Sem `OMDB_KEY` responde `503`. |
| Episódios TVMaze | `GET /api/tvmaze/lookup/shows?imdb=tt...` e `GET /api/tvmaze/shows/<id>/episodes` | `https://api.tvmaze.com/...` | Sem chave. |
| Trailer (YouTube via kora) | `GET /api/video?id=<youtubeId>` e `/api/thumb?id=<youtubeId>` | `TRAILER_BASE` (`/api/video`, `/api/thumb`) | Repassa `Range` e responde `206` com `Content-Range`; use como `src` do `<video>` (mesma origem). |
| API Fenix (streams/arquivos) | `GET /api/fenix/<caminho>` | `FENIX_BASE/<caminho>` | O worker injeta `Authorization: Bearer <FENIX_API_KEY>`. Ex.: `/api/fenix/api/movies/550/streams`, `/api/fenix/api/series/1399/streams/1/1`, `/api/fenix/api/series/1399/seasons`, `/api/fenix/api/seasons/<id>/episodes`, e o stream `/api/fenix/stream/<token>`. Repassa `Range` para vídeo. |

- `GET /api/health` é público e responde `{ "ok": true }`.
- Erros dos proxies: `400` caminho/parâmetro inválido, `401` sem sessão, `404` upstream não encontrado, `405` método errado, `502` falha no upstream, `503` chave não configurada. Respostas de erro são JSON `{ "error": "..." }` e não expõem chaves.
- Exemplo de migração em `web/src/api.ts`:
  - `api(settings, path)` → `fetch("/api/fenix" + path)` (sem `Authorization`, sem `apiBase`/`apiKey`).
  - `streamUrl(_, stream)` → `"/api/fenix" + stream.playback_url`.
- Exemplo em `web/src/catalog.ts`:
  - `TMDB_BASE` → `"/api/tmdb"`; remover `api_key`/`Authorization` do cliente.
  - `FANART_BASE` → `"/api/fanart"` (remover `api_key` da URL).
  - `OMDB_BASE` → `"/api/omdb"` (remover `apikey` da URL).
  - `TVMAZE_BASE` → `"/api/tvmaze"`.

## Segurança do site

O site estático (`web/public/_headers` → copiado para `dist/_headers`) envia:

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `Cross-Origin-Opener-Policy: same-origin`
- `Content-Security-Policy` com:
  - `script-src 'self'` (sem scripts inline; o Vite já gera script externo)
  - `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com` (Solid usa `style` inline)
  - `font-src 'self' https://fonts.gstatic.com`
  - `img-src 'self' data: blob: https://image.tmdb.org https://assets.fanart.tv https://static.tvmaze.com`
  - `media-src 'self' blob:`
  - `connect-src 'self'` (o frontend só chama `/api/*` no mesmo domínio; as chaves são injetadas pelo worker no servidor).
  - `frame-ancestors 'none'; base-uri 'self'; form-action 'self'`

As respostas de `/api/*` já enviam os cabeçalhos de segurança do worker e `Cache-Control: no-store` para JSON/sessão. Não há CORS liberado (mesma origem apenas).

## Infraestrutura publicada

- Worker: `matflix` — https://matflix.mateusxtgames.workers.dev (assets em `web/dist` + script em `web/worker/index.js`).
- KV: binding `AUTH_KV`, id `dc50881fd32840178a1b62b5d579125b`, namespace `AUTH_KV`.
- Variáveis públicas (`[vars]` em `web/wrangler.toml`): `AUTH_USER`, `AUTH_DISPLAY_NAME`, `FENIX_BASE`, `TRAILER_BASE`.
- Worker secrets (não ficam no repositório): `AUTH_PASSWORD_HASH`, `TMDB_TOKEN`, `FENIX_API_KEY`. Opcionais: `FANART_KEY`, `OMDB_KEY` (se ausentes, os proxies respondem `503` e o frontend deve degradar sem erro).

### Comandos úteis

```bash
cd web

# Testes unitários do worker (Node 22+)
node --test worker/worker.test.mjs

# Rodar localmente (copie worker/.dev.vars.example para web/.dev.vars e preencha)
npx wrangler dev

# Publicar (o build do frontend deve existir em web/dist antes)
pnpm build
npx wrangler deploy

# Trocar a senha
node worker/hash-password.mjs "nova-senha-forte" | npx wrangler secret put AUTH_PASSWORD_HASH

# Trocar chaves
printf '%s' "$VALOR" | npx wrangler secret put TMDB_TOKEN
printf '%s' "$VALOR" | npx wrangler secret put FENIX_API_KEY
```

## Status da integração do frontend

- Integração concluída em `web/src`: tela de login (`login.tsx`), gate de sessão em `app.tsx`, proxies em `api.ts` e `catalog.ts`, tela "Conta e cache" e logout. Nenhuma chave fica no bundle, no `localStorage` ou em requisições do navegador.
- CSP do site ajustada para `connect-src 'self'`.
- Para publicar: `cd web && pnpm build && npx wrangler deploy` a partir da branch `cloudflare-worker`. Depois do deploy, rotacione as chaves antigas (Fenix/TMDB) e atualize os secrets, porque o bundle antigo ainda expõe as chaves antigas.

## Observações para o agente do frontend

- O bundle antigo publicado ainda contém as chaves antigas do build anterior até o frontend ser recompilado e publicado sem `VITE_API_KEY`/`VITE_TMDB_TOKEN`. Depois do deploy do novo frontend, rotacione as chaves antigas (Fenix/TMDB) e atualize os secrets.
- O servidor de trailer/Fenix em `https://api.ascenda.digital` (kora) pode ficar temporariamente fora do ar; o worker espera até 15s (JSON) ou 45s (cabeçalhos de vídeo) e responde `502` nesses casos, sem travar a requisição. A UI deve mostrar uma mensagem amigável, como "Serviço de vídeo indisponível no momento".
- O cookie só funciona em HTTPS ou em `localhost`. Testes locais devem usar `http://localhost:<porta>` (não `127.0.0.1` em outro host) para o cookie ser aceito pelo navegador.
- Não commitar `web/.dev.vars` nem arquivos com chaves.

## Painel Admin (`/api/admin/*`) e Migração D1

Todos os endpoints abaixo exigem sessão válida com `role: "admin"`. Não autenticado retorna `401`; usuário comum retorna `403`. Rate limit: 60 req/min por IP.
Mutações administrativas baseadas em cookie (`POST`, `PATCH`, `DELETE`) validam `Origin` / `Referer` e `Sec-Fetch-Site: same-origin` (proteção CSRF; retorna `403` se inválido ou ausente).

| Endpoint | Método | Descrição |
| --- | --- | --- |
| `/api/admin/users` | `GET` | Lista usuários no D1 (`username`, `name`, `role`, `status`, datas e contagem de `active_sessions`), sem `password_hash`. |
| `/api/admin/users` | `POST` | Cria usuário `{ username, password, name, role }` no D1 com hash PBKDF2. |
| `/api/admin/users/:username` | `PATCH` | Atualiza `name`, `role` e/ou `status` (`active` \| `disabled`). Desativar ou rebaixar de `admin` incrementa `session_version` e revoga sessões; bloqueia autodesativação, autorrebaixamento e ação sobre o último admin ativo. |
| `/api/admin/users/:username/password` | `POST` | Redefine a senha `{ password }`, incrementa `session_version`, revoga todas as sessões ativas do usuário e retorna `revoked_sessions`. |
| `/api/admin/users/:username/reactivate` | `POST` | Reativa explicitamente uma conta desativada (`status = 'active'`). |
| `/api/admin/users/:username` | `DELETE` | Exclusão definitiva do usuário e sessões em cascata. Exige `{ current_password, confirm_username }` (reautenticação do admin) e impede autoexclusão ou exclusão do último admin ativo. |
| `/api/admin/users/:username/sessions/revoke-all` | `POST` | Incrementa `session_version` e revoga todas as sessões do usuário, retornando `revoked_sessions`. |
| `/api/admin/sessions` | `GET` | Lista sessões ativas válidas (removendo expiradas/órfãs), expondo apenas `public_id` (nunca o token bruto nem `token_hash`). |
| `/api/admin/sessions/:public_id` | `DELETE` | Encerra uma sessão individual pelo `public_id`. |
| `/api/admin/migration/kv-to-d1` | `POST` | Migra usuários legados do `AUTH_KV` (`user:*`) e env (`AUTH_USER`/`AUTH_PASSWORD_HASH`) para o D1 de forma idempotente (`ON CONFLICT DO NOTHING`), sem apagar `AUTH_KV`. |
| `/api/admin/metrics/vps` | `GET` | Proxy autenticado para `${TRAILER_BASE}/api/video?metrics=1` (timeout 10s, header `X-Metrics-Key` / `Bearer`). |
| `/api/admin/metrics/costs` | `GET` | Retorna custos mensais configuráveis via env vars (`COST_CURRENCY`, `COST_VPS_MONTHLY`, `COST_CF_MONTHLY`, `COST_TMDB_MONTHLY`, `COST_FANART_MONTHLY`, `COST_OMDB_MONTHLY`). |
| `/api/admin/logs` | `GET` / `DELETE` | Lista ou limpa `admin:logs` armazenados temporariamente no `AUTH_KV`. |

### Provisionamento do D1 e Migração (KV/env → D1)

1. **Criar o banco D1 (ação manual pendente):**
   ```bash
   cd web
   npx wrangler d1 create matflix-auth
   ```
   Copie o `database_id` retornado e preencha em `web/wrangler.toml` na seção `[[d1_databases]]` (remova o `#` de `database_id`).

2. **Aplicar migrations no D1:**
   ```bash
   # Local (para dev/teste)
   npx wrangler d1 migrations apply matflix-auth --local
   # Remoto (produção)
   npx wrangler d1 migrations apply matflix-auth --remote
   ```

3. **Migrar usuários existentes antes do deploy (idempotente, sem apagar `AUTH_KV`):**
   ```bash
   # Exporta env + usuários KV (`user:*`) para SQL idempotente:
   node worker/migrate-kv-to-d1.mjs --env-file .dev.vars --from-wrangler --remote --out /tmp/migrate-users.sql
   # Ou a partir de um arquivo JSON exportado:
   node worker/migrate-kv-to-d1.mjs --env-file .dev.vars --kv-json kv-users.json --out /tmp/migrate-users.sql

   # Aplica no D1 remoto:
   npx wrangler d1 execute matflix-auth --remote --file=/tmp/migrate-users.sql
   ```
   Também é possível re-sincronizar usuários legados do `AUTH_KV` via `POST /api/admin/migration/kv-to-d1` após autenticado como admin. **Não apague as chaves `user:*` do `AUTH_KV` antes de confirmar todos os logins no D1.**

4. **Estratégia de rollback:**
   - Como `AUTH_KV` não é apagado durante a migração, o rollback de emergência consiste em reverter o deploy do Worker para a versão anterior (`npx wrangler rollback` ou deploy do commit anterior).
   - Caso novos usuários tenham sido criados no D1 após o cutover, exporte-os antes de qualquer desativação permanente (`npx wrangler d1 export matflix-auth --remote --output=backup.sql`).
