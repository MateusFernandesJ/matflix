# Prompt para agente: Dashboard de Admin do SAMFLIX

Cole este prompt integralmente em um novo agente (Codex/Claude) que trabalhará no
repositório SAMFLIX, na branch `cloudflare-worker`, diretório `.worktree-cloudflare`.
(Espelho de `.worktree-cloudflare/docs/ADMIN_DASHBOARD_PROMPT.md`.)

## Contexto do projeto

SAMFLIX é um app privado de streaming estilo Netflix. Frontend SolidJS em
`.worktree-cloudflare/web`, backend de auth/proxies em Cloudflare Worker
(`web/worker/index.js`), trailer API em Go na VPS kora (`tmdb/main.go`,
binário `/opt/trailer-api/tmdb`), e API de streams em Rust na mesma VPS
(`src/`, binário `/opt/fenixplayer/fenixplayer`).

Autenticação: cookie `samflix_session` (HttpOnly/Secure/SameSite=Lax) no KV
`AUTH_KV`. Usuário único hoje: `mateus`. Todas as rotas `/api/*` (exceto
login/logout/me/health) exigem sessão.

Design system: `.worktree-cloudflare/web/src/tokens.css`, `base.css`,
`styles.css` (tema Midnight, SolidJS, classes `.btn`, `.topbar`, `.modal-*`,
`.profile-menu`, etc.). Use esses arquivos como base visual; não invente
novos tokens sem necessidade.

## Objetivo

Criar um **dashboard de admin** integrado ao SAMFLIX, acessível apenas ao
usuário admin, que permita:

1. Monitorar a VPS kora (CPU, RAM, disco, swap, serviços, uptime).
2. Monitorar o gasto/custo (Cloudflare Workers requests/KV, VPS, limites de
   plano; valores manuais quando não houver API de billing).
3. Criar e monitorar usuários (lista, criação, desativação, sessões ativas).

## Escopo (MVP)

Entregue o menor conjunto que funcione end-to-end:

- Rota `/admin` (ou seção `#/admin`) no frontend, protegida por sessão admin.
- Backend: novos endpoints `/api/admin/*` no Worker, protegidos por sessão e
  verificação de admin.
- Painel com 3 abas: "VPS", "Custos", "Usuários".
- Dados de VPS: endpoint no trailer API Go (ou Rust) que expõe métricas
  básicas do host (CPU load, RAM, disco, uptime, status de serviços).
- Usuários: armazenados no KV `AUTH_KV` (prefixo `user:`), com criação por
  admin e listagem. Sessões existentes continuam funcionando.

## Design system (obrigatório)

- Reuse `tokens.css`, `base.css`, `styles.css`. Não substitua o tema.
- Componentes visuais devem seguir as classes existentes: `.topbar`,
  `.btn btn--primary/secondary`, `.profile-menu`, `.modal-backdrop`,
  `.modal-card`, `.inline-banner`, `.chip`, `.netflix-grid` (se aplicável),
  `.catalog-row`.
- Tipografia e cores via variáveis CSS (`--color-*`, `--space-*`,
  `--text-*`). Não hardcode hex.
- Responsivo: mobile (< 40rem) e desktop. Reuse breakpoints existentes.
- Acessibilidade: foco visível, `aria-label`, navegação por teclado.

## Backend — Worker (`web/worker/index.js`)

Adicione:

1. **Verificação de admin.** Hoje só existe usuário `mateus`. Opções:
   - Tratar `session.user === env.AUTH_USER` como admin (simples, MVP).
   - Ou adicionar campo `role` na sessão KV. Preferir a segunda para permitir
     múltiplos admins no futuro, mas manter compatibilidade: sessões antigas
     sem `role` são admin se `user === AUTH_USER`.
   - Middleware helper `requireAdmin(request, env)` que retorna 403 se não
     admin.

2. **Endpoints `/api/admin/*`** (todos exigem sessão + admin):
   - `GET /api/admin/users` → lista usuários (sem hash de senha).
   - `POST /api/admin/users` → cria usuário `{ username, password, name, role }`.
     Gera hash PBKDF2 (reusar `hashPassword`), salva em KV `user:<username>`.
   - `DELETE /api/admin/users/:username` → desativa (marca `disabled: true`,
     não apaga).
   - `GET /api/admin/sessions` → lista sessões ativas (prefixo `session:` no
     KV) com usuário, expiração, IP se disponível. KV não guarda IP hoje; pode
     omitir ou adicionar no createSession.
   - `DELETE /api/admin/sessions/:token` → revoga sessão.
   - `GET /api/admin/metrics/vps` → proxy para o endpoint de métricas da VPS
     (trailer API ou Rust). Timeout 10s.
   - `GET /api/admin/metrics/costs` → retorna estrutura de custos (ver abaixo).

3. **Armazenamento de usuários.** Migrar auth atual para ler de KV `user:<username>`.
   - Manter `AUTH_USER`/`AUTH_PASSWORD_HASH` como fallback para o admin
     inicial (compatibilidade). Se `user:<username>` existir, usa ele.
   - `handleLogin`: buscar usuário no KV primeiro; se não existir, fallback
     para env (admin inicial). Verificar `disabled`.
   - Não quebrar sessões existentes.

4. **Rate limit e segurança.** Reusar rate limit de login. Novos endpoints
   admin: rate limit por IP (ex.: 60 req/min). Não expor hashes.

## Backend — métricas da VPS

Adicionar ao trailer API Go (`tmdb/main.go`) ou ao Rust um endpoint
`GET /api/metrics` (protegido por header `X-Metrics-Key` ou Bearer
`FENIX_API_KEY` reusado) retornando JSON:

```json
{
  "host": "kora",
  "uptime_seconds": 12345,
  "cpu_load_1m": 0.42,
  "memory": { "total_bytes": ..., "used_bytes": ..., "available_bytes": ... },
  "swap": { "total_bytes": ..., "used_bytes": ... },
  "disk": [ { "mount": "/", "total_bytes": ..., "used_bytes": ... } ],
  "services": [
    { "name": "trailer-api.service", "active": true, "memory_bytes": ... },
    { "name": "fenixplayer.service", "active": true, "memory_bytes": ... },
    { "name": "ytproxy.service", "active": true, "memory_bytes": ... },
    { "name": "kora-tunnel.service", "active": true, "memory_bytes": ... }
  ],
  "tmp": { "path": "/var/lib/trailer-api/tmp", "used_bytes": ... }
}
```

Coleta via `/proc` (Linux) e `systemctl is-active` / `systemctl show`. Manter
simples e sem dependências externas. Timeout curto.

O Worker faz proxy para esse endpoint via `TRAILER_BASE` ou `FENIX_BASE`
(escolher um; preferir trailer API porque já roda na mesma VPS).

## Custos

Cloudflare não expõe billing por API simples no plano free. MVP:

- Endpoint `/api/admin/metrics/costs` retorna estrutura com valores
  **configuráveis via env/variáveis** no Worker:
  ```json
  {
    "currency": "USD",
    "items": [
      { "name": "VPS kora", "monthly": 0, "source": "manual", "note": "preencher" },
      { "name": "Cloudflare Workers", "monthly": 0, "source": "free tier", "note": "100k req/dia" },
      { "name": "TMDB API", "monthly": 0, "source": "free" },
      { "name": "Fanart.tv", "monthly": 0, "source": "free" },
      { "name": "OMDb", "monthly": 0, "source": "free" }
    ],
    "total_monthly": 0
  }
  ```
- Permitir override via Worker env vars `COST_VPS_MONTHLY`, etc. (opcional).
- Dashboard exibe tabela + total + nota "valores manuais; atualize as env vars".

## Frontend

- Adicionar rota `#/admin` e link no menu de perfil (só se admin).
- Detectar admin: `GET /api/auth/me` deve retornar `role` (ou `isAdmin`).
  Adicionar ao payload de login/me.
- Páginas:
  - **VPS**: cards de métricas (CPU load, RAM bar, disco bar, swap, uptime),
    lista de serviços com status (verde/vermelho), botão "Atualizar".
  - **Custos**: tabela de custos + total.
  - **Usuários**: tabela (username, nome, role, disabled, sessões), botão
    "Novo usuário" (modal), ação desativar/revogar sessão.
- Reusar componentes existentes: modal (`.modal-backdrop`/`.modal-card`),
  botões, inputs. Criar novos componentes apenas quando necessário, em
  `web/src/admin.tsx` (ou pasta `web/src/admin/`).
- Estado de loading/erro consistente com o app (`.inline-banner`).

## Segurança (obrigatório)

- Chaves nunca no bundle. Métricas da VPS via proxy do Worker (não chamar
  kora direto do navegador; CSP `connect-src 'self'`).
- Admin endpoints retornam 403 para não-admin, 401 para não autenticado.
- Não logar senhas/hashes. Listagem de usuários omite `password_hash`.
- Cookies HttpOnly; frontend usa `credentials: "same-origin"`.

## Entregáveis

1. `web/src/admin.tsx` (ou pasta) com as 3 abas.
2. Alterações em `web/src/app.tsx` para rota `/admin` e link condicional.
3. Alterações em `web/worker/index.js` para endpoints admin + proxy métricas.
4. Alterações em `tmdb/main.go` (ou `src/`) para endpoint `/api/metrics`.
5. Testes do Worker (`worker/worker.test.mjs`) estendidos para novos
   endpoints (admin 401/403, criação de usuário, listagem).
6. Atualizar `docs/AUTH.md` e `docs/SYSTEM_LOG.md` com novos endpoints e
   logs de admin.

## Critérios de aceite

- Usuário não-admin não acessa `/admin` (redirect para home) e recebe 403
  nos endpoints.
- Admin vê métricas da VPS atualizadas ao clicar "Atualizar".
- Admin cria usuário; novo usuário consegue logar.
- Admin desativa usuário; login do usuário desativado retorna 401.
- Admin revoga sessão; sessão revogada retorna 401.
- Nenhuma chave aparece no bundle (`grep` por secrets).
- `node --test worker/worker.test.mjs` passa.
- Build `pnpm build` sem erros.

## Fora de escopo (não fazer agora)

- Billing real via API Cloudflare (valores manuais bastam).
- Gráficos históricos de métricas (apenas snapshot atual).
- Múltiplos níveis de permissão além de admin/user.
- Edição de senha de usuário existente (apenas criação e desativação no MVP).

## Observações

- Deploy sempre da branch `cloudflare-worker`, nunca da `main`.
- Não commitar `tmdb/`, `.env`, `.dev.vars`.
- Responder ao usuário em PT-BR, curto.
- Antes de publicar: `cd web && pnpm build && npx --yes wrangler@4.176.0 deploy`.
- Após deploy, rotacionar chaves se necessário (ver `AUTH.md`).
