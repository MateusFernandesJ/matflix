# Feature de anime (HiAnime + AllAnime/Miruro, AniSkip, HLS/VTT e logs)

## Arquitetura

- **Frontend SolidJS** em `web/`: build estático (`web/dist`) servido apenas pelo
  Cloudflare Worker (assets, sem lógica de backend).
- **Backend Rust/Axum na VPS kora**: provedores de anime, AniSkip, proxy HLS/VTT,
  logs estruturados, catálogo Telegram e streaming existente. Exposto por HTTPS
  através do Caddy (`deploy/Caddyfile`).
- **Filmes e séries continuam iguais**: rotas `/api/movies/{id}/streams`,
  `/api/series/{id}/streams/{season}/{episode}`, temporadas e episódios não mudam.
  O frontend só desvia para `/api/anime/*` quando o título do TMDB é animação
  japonesa (`genre_ids` contém 16 e `original_language` é `ja`).

```
Browser (SolidJS no Worker)
   │  Authorization: Bearer <FENIX_API_KEY>
   ▼
Caddy (HTTPS) → Rust/Axum na VPS kora
   ├─ HiAnime (primário) → AllAnime/ani-cli → Miruro → mgeb/cotonet (legado)
   ├─ AniSkip (malId + episódio)
   ├─ /stream/hls/{token}  (playlist, variantes, segmentos; Referer/Origin upstream)
   ├─ /stream/vtt/{token}  (legendas VTT/SRT; prioridade pt-BR)
   └─ /api/admin/logs      (Bearer; buffer em memória sem segredos)
```

## Processo de análise (overthink)

### Requisitos e restrições

1. O Worker Cloudflare deve servir **somente** frontend SolidJS.
2. O backend inteiro roda na VPS kora (memória limitada, sem headless browser).
3. O stream HLS precisa de `Referer`/`Origin` do embed; o navegador não consegue
   enviar esses headers em `<video>`/`<track>`, então o proxy é obrigatório.
4. Legendas devem priorizar `pt-BR` e funcionar via `<track>` cross-origin.
5. O cliente precisa de `streamUrl`, `subtitles`, `skipTimes` (`introStart`/
   `introEnd`) e `providerUsed`, mas filmes/séries não podem quebrar.

### Alternativas avaliadas

| Decisão | Alternativas | Escolha e motivo |
| --- | --- | --- |
| Onde roda o backend | Worker proxy / backend no Worker | **VPS kora**. Worker tem limites de CPU/tempo e não combina com proxy de stream longo, Range e HLS; além disso as chaves ficam fora do Worker. O Worker só entrega `dist/`. |
| Provedor primário | AllAnime primeiro / Miruro primeiro / HiAnime primeiro | **HiAnime primeiro** (`https://hianime.fm`, redirecionando `hianime.at`). Fluxo validado ao vivo: busca → episódios → servidores `sub` → embed Zoko (`window.__P` em XOR/base64) → `master.m3u8`. AllAnime fica como fallback ani-cli e Miruro como fallback já existente. |
| AllAnime | FlareSolverr/headless no Worker ou na VPS | **Cliente HTTP direto com paridade ani-cli** (GraphQL GET, APQ hash, decrypt `tobeparsed` AES-256-CTR e XOR 0x38/`clock.json`). Sem browser na VPS de 946 MiB. Se o Cloudflare bloquear, o fallback automático segue para Miruro e o motivo fica nos logs. |
| Contrato da API | Resposta crua por provedor | **Camada normalizada** no Rust: `streamUrl`, `subtitles`, `skipTimes`, `providerUsed`, mantendo `streams`/`playback_url` antigos para compatibilidade. |
| Legendas | URL direta do provedor no `<track>` | **Proxy `/stream/vtt/{token}`** com token de capacidade: envia Referer/Origin upstream, converte SRT→VTT e devolve `text/vtt`. Ordenação coloca `pt-BR` primeiro e marca a primeira faixa como `default`. |
| Skip | Só AniSkip / só metadados do embed | **AniSkip primeiro** (usando `malId` do embed ou do metadado/AniList) e `skip.intro/outro` do embed como fallback. O player também consulta `/api/anime/skip-times` se o stream não trouxer `skipTimes`. |
| Logs | Só journald / KV no Worker | **Ring buffer em memória no Rust** + endpoint `GET /api/admin/logs` protegido pelo Bearer existente; journald continua com `tracing`. Detalhes passam por sanitização (remove query de URL, Bearer/Basic e tokens longos). |
| Proxy HLS | Repassar URL do CDN | **Proxy `/stream/hls/{token}`** que reescreve playlists e assina cada URL de variante/segmento/chave (`u=` + `s=` HMAC-SHA256 truncado), com retry curto e headers upstream. |

### Verificação

- Testes unitários Rust (`cargo test`): parsers HiAnime, decode Zoko, AES-256
  vetor FIPS-197, decrypt AllAnime, decode XOR, normalização de idioma/legendas,
  skipTimes, reescrita HLS/assinatura, normalização VTT/SRT, logs e payload
  normalizado.
- Testes de lógica do frontend (`pnpm test`): detecção de anime, ordenação pt-BR,
  skipTimes, detecção HLS, merge do payload normalizado.
- Build do frontend (`pnpm build`) e smoke test real: HiAnime respondeu
  `providerUsed: hianime`, playlist HLS e variante 200 através do proxy, VTT 200
  `text/vtt`, `/api/admin/logs` 401 sem Bearer e 200 com Bearer.

## API de anime

Todas as rotas `/api/*` exigem `Authorization: Bearer <FENIX_API_KEY>`.

- `GET /api/anime/movies/{tmdb_id}/streams?title=...&imdb_id=...`
- `GET /api/anime/series/{series_id}/streams/{season}/{episode}?title=...&imdb_id=...`
- As rotas antigas `/api/movies/{id}/streams?anime=1` e
  `/api/series/{id}/streams/{season}/{episode}?anime=1` usam o mesmo pipeline.
- `GET /api/anime/resolve?q=Titulo&tmdb_id=123`
- `GET /api/anime/skip-times/{mal_id}/{episode}?length=0`
- `GET /api/admin/logs?limit=100` (autenticado, sem segredos)

Resposta normalizada (exemplo reduzido):

```json
{
  "series_id": 1,
  "season": 1,
  "episode": 1,
  "provider": "anime",
  "providerUsed": "hianime",
  "streamUrl": "/stream/hls/<token>",
  "type": "hls",
  "malId": 20,
  "skipTimes": {
    "introStart": 1,
    "introEnd": 102,
    "outroStart": 1280.484,
    "outroEnd": 1369.984
  },
  "subtitles": [
    { "url": "/stream/vtt/<token>", "lang": "pt-BR", "label": "Português", "default": true }
  ],
  "streams": [
    {
      "token": "<token>",
      "title": "HiAnime · ZokoAnime (SUB)",
      "quality": "HLS",
      "mime_type": "application/vnd.apple.mpegurl",
      "size_bytes": 0,
      "file_name": "hianime_1_s1_e1.m3u8",
      "playback_url": "/stream/hls/<token>",
      "provider": "hianime",
      "is_hls": true,
      "subtitles": [],
      "skipTimes": {}
    }
  ]
}
```

- `streamUrl` é sempre um caminho local do proxy (`/stream/hls/{token}` ou
  `/stream/ext/{token}`); o frontend prefixa `apiBase`.
- `GET /api/anime/skip-times/{mal}/{ep}` mantém `found`, `op` e `ed` e também
  devolve `introStart`, `introEnd`, `outroStart`, `outroEnd` no topo.

## Provedores e fallback

A ordem vem de `ANIME_PROVIDERS` (padrão `hianime,allanime,miruro`). Um provedor
que falha ou retorna vazio é registrado em log e o próximo é tentado
automaticamente. Se todos falharem, `mgeb`/`cotonet` são tentados por último
quando há `imdb_id` (compatibilidade com o fallback anterior).

### HiAnime (primário)

1. `GET {HIANIME_BASE}/search?keyword=...` → slugs `nome-id`.
2. `GET /api/theme/episode/list/{id}` (XHR + Referer do watch) → `data-number`/`data-id`.
3. `GET /api/theme/episode/servers?episodeId=...` → servidores `data-type=sub|hsub`;
   `data-hash` é base64 do embed. Ordem: ZokoAnime, ZokoStream, VidPlay/VidTube.
4. Embed Zoko: `window.__P="..."` → base64 → XOR `otaku-embed-v1` → JSON com
   `src`, `subtitles[]`, `skip.intro/outro` e `malId` no path `/mal/<id>/`.
5. Embed genérico: `data-id` + `/stream/getSources` (ou `getSourcesNew`).
6. Stream: `Referer: <origem-do-embed>/`, `Origin: <origem-do-embed>`;
   `malId` extraído do embed alimenta o AniSkip.

### AllAnime (fallback ani-cli)

1. GraphQL GET `ALLANIME_API` com query `shows` e headers `ALLANIME_REFERER`/Origin.
2. Episódio com APQ (`ALLANIME_EPISODE_HASH`), retry com query completa.
3. `sourceUrls` em texto plano ou `tobeparsed` criptografado (AES-256-CTR,
   chave `SHA256("Xot36i3lK3:v1")`, IV `[1..13]`, contador inicial 2).
4. `--hex` decodificado com XOR `0x38`; caminhos `/clock?` viram
   `ALLANIME_CLOCK_HOST/.../clock.json?`; `links[]` e `subtitles[]` viram streams
   HLS/MP4 e faixas VTT.
5. Se o Cloudflare devolver 403, o fallback continua automaticamente.

### Miruro (fallback existente)

Mantém a busca/scraping de `miruro.cx` já presente em `src/providers.rs` e agora
marca os streams com `provider: "miruro"` e `is_hls`.

### Headers HLS/VTT

- O proxy HLS envia `Referer` e `Origin` salvos no `ExtStream` para playlists,
  variantes, chaves e segmentos.
- O proxy VTT usa os mesmos headers da legenda; respostas `Content-Type` são
  forçadas para `application/vnd.apple.mpegurl` (playlist) ou `text/vtt` (legenda).
- CORS continua opt-in por `FENIX_ALLOWED_ORIGIN` — configure a origem do Worker.

## Configuração na VPS kora

Copie `deploy/fenixplayer.env.example` para `/etc/fenixplayer/fenixplayer.env`
(`chmod 640`, `root:fenixplayer`) e ajuste:

| Variável | Padrão | Uso |
| --- | --- | --- |
| `ANIME_PROVIDERS` | `hianime,allanime,miruro` | Ordem do fallback automático |
| `HIANIME_BASE` | `https://hianime.fm` | Base do HiAnime (`hianime.at` redireciona para `.fm`) |
| `ALLANIME_API` | `https://api.allanime.day/api` | GraphQL do AllAnime |
| `ALLANIME_CLOCK_HOST` | `https://allanime.day` | Host dos `clock.json` |
| `ALLANIME_REFERER` | `https://youtu-chan.com/` | Referer/Origin do AllAnime |
| `ALLANIME_EPISODE_HASH` | hash APQ atual | Hash da persisted query de episódio |
| `ANISKIP_BASE` | `https://api.aniskip.com` | API do AniSkip |
| `FENIX_LOG_CAPACITY` | `500` | Tamanho do buffer de logs |
| `FENIX_ALLOWED_ORIGIN` | — | Origem HTTPS do Worker |

O arquivo de ambiente é carregado pelo systemd (`deploy/fenixplayer.service`);
nenhuma chave de provedor é necessária (HiAnime/AllAnime/AniSkip são públicos).
Logs completos continuam no journald: `journalctl -u fenixplayer -f`.

### Logs estruturados

Eventos registrados (sem URL completa, sem token, sem header):

- `server_started` (`bind`)
- `anime_provider_success` (`provider`, ids, contagem de streams)
- `anime_provider_failed` / `anime_provider_empty` (`provider`, motivo curto)
- `anime_all_providers_failed`
- `aniskip_resolved` (`mal_id`, episódio, `found`, `intro`)
- `hls_upstream_failed` / `vtt_upstream_failed` (status HTTP)

`GET /api/admin/logs` exige o Bearer e devolve `{ logs, count, capacity }`; os
detalhes são sanitizados por `sanitize_detail` (remove query strings de URL,
credenciais `Bearer`/`Basic`, tokens hex/base64 longos e caracteres de controle).

## Cloudflare Worker (somente frontend)

- Configuração: `web/wrangler.toml` (assets de `./dist`, SPA fallback, sem script
  de Worker e sem rotas de API).
- Deploy: `cd web && pnpm install --frozen-lockfile && pnpm build && npx wrangler deploy`.
- No dashboard: Root directory `web`; build `pnpm install --frozen-lockfile && pnpm build`;
  deploy `npx wrangler deploy`; variáveis `VITE_API_BASE`, `VITE_API_KEY`,
  `VITE_TMDB_TOKEN`.
- O Worker não guarda chaves de backend nem faz proxy de vídeo. Configure
  `FENIX_ALLOWED_ORIGIN` na VPS com a URL do Worker.
- Passo a passo em `deploy/CLOUDFLARE.md`.

## Limitações conhecidas

- HiAnime depende hoje do servidor ZokoAnime; se ele cair, o fallback AllAnime/Miruro
  é acionado. `VidPlay/VidTube` é tentado como servidor alternativo quando presente.
- AllAnime pode responder desafio Cloudflare (403) em IPs de datacenter; nesse
  caso o log mostra `anime_provider_failed` e o Miruro assume.
- Temporadas de anime no HiAnime são slugs separados; para `season > 1` a busca
  tenta `"Título Season N"` e depois o título puro (heurística).
- Se o provedor só oferecer legenda em inglês, a faixa inglesa é usada; pt-BR é
  priorizado sempre que existir.
- O endpoint de logs é em memória (perde no restart); o histórico completo fica
  no journald.
