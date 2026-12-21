# Frontend no Cloudflare Workers

## Build local

```bash
cd web
pnpm install --frozen-lockfile
pnpm build
```

O build gera `web/dist/`.

## Deploy manual (Wrangler)

Na raiz do repo:

```bash
npx wrangler deploy
```

Ou em `web/`:

```bash
npx wrangler deploy
```

## Deploy por Git (Cloudflare Dashboard)

1. No Cloudflare Dashboard, abra Workers & Pages e conecte este repositorio.
2. Escolha a branch `cloudflare-worker`.
3. Configure:
   - Root directory: `web` (obrigatorio).
   - Build command: `pnpm install --frozen-lockfile && pnpm build`
   - Deploy command: `npx wrangler deploy`

   Nao use Root directory `/`: a instalacao automatica de dependencias roda na raiz do repo, onde nao ha `package.json`, e falha antes do build command.
   Se ainda vir "packages field missing or empty", confirme que a branch selecionada e `cloudflare-worker` e limpe o cache de build (Retry deployment -> Clear build cache).
4. Em Variables and Secrets, defina:
   - `VITE_API_BASE` (ex.: https://api.ascenda.digital)
   - `VITE_API_KEY`
   - `VITE_TMDB_TOKEN`
   - `VITE_FANART_KEY` (opcional)
   - `VITE_OMDB_KEY` (opcional)
   - `VITE_TVMAZE_KEY` (opcional)
5. Salve e aguarde o build.

## Observacoes

- O frontend e estatico (SolidJS/Vite). O backend Rust continua separado.
- As chaves VITE_* sao embutidas no bundle JavaScript. Nao commite valores reais.
- `not_found_handling = "single-page-application"` cobre rotas do app.
```