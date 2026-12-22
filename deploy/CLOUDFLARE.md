# Frontend SolidJS no Cloudflare Worker (assets apenas)

O Cloudflare Worker serve **somente** o build estático do SolidJS (`web/dist`).
O backend Rust (HiAnime, AllAnime/Miruro, AniSkip, proxy HLS/VTT, logs e
Telegram) continua na VPS kora, atrás do Caddy/HTTPS. O Worker não tem script de
API nem guarda segredos do backend.

## Build local

```bash
cd web
pnpm install --frozen-lockfile
pnpm test
pnpm build
```

O build gera `web/dist/`.

## Deploy manual com Wrangler

```bash
cd web
pnpm build
npx wrangler deploy
```

A configuração `web/wrangler.toml` usa `[assets]` com diretório `./dist` e
`not_found_handling = "single-page-application"`. Não há `main` nem rotas de
Worker.

## Deploy por Git (Cloudflare Dashboard)

1. Abra Workers & Pages e conecte o repositório.
2. Selecione a branch do deploy (ex.: `agente-fb2` ou `main` após merge).
3. Configure:
   - Root directory: `web` (obrigatório).
   - Build command: `pnpm install --frozen-lockfile && pnpm build`
   - Deploy command: `npx wrangler deploy`
4. Em Variables and Secrets, defina:
   - `VITE_API_BASE` — URL HTTPS pública do backend na VPS kora (ex.: `https://api.ascenda.digital`)
   - `VITE_API_KEY` — mesma `FENIX_API_KEY` da VPS
   - `VITE_TMDB_TOKEN` — token de leitura do TMDB
5. Salve e aguarde o build.

As variáveis `VITE_*` ficam embutidas no bundle JavaScript; não commite valores
reais.

## Lado da VPS kora

No `/etc/fenixplayer/fenixplayer.env`:

```env
FENIX_ALLOWED_ORIGIN=https://SEU-WORKER.workers.dev
ANIME_PROVIDERS=hianime,allanime,miruro
HIANIME_BASE=https://hianime.fm
ANISKIP_BASE=https://api.aniskip.com
```

Depois: `systemctl restart fenixplayer`. O CORS só libera a origem configurada
(necessário para `<track>` VTT e chamadas `/api/*`).

## Observações

- `pnpm-lock.yaml` inclui `hls.js` (player HLS no navegador).
- O endpoint admin de logs fica na VPS: `GET https://SEU-BACKEND/api/admin/logs`
  com `Authorization: Bearer <FENIX_API_KEY>`.
- O Worker serve apenas `index.html`, JS/CSS e assets; nenhuma chave de provedor
  de vídeo passa pelo Worker.
