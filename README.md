# [NETFLIX FREE](https://filme.ascenda.digital/)

Backend em Rust + Axum + Tokio que reproduz o protocolo do bot `@fenixplayerbot`
observado no app de referência [fenixplus/fenixapp](https://github.com/fenixplus/fenixapp).
Usa sessão de usuário Telegram via MTProto (grammers), SQLite, e proxy HTTP com Range
sem transcodificação e sem baixar filmes inteiros.

## O que o app de referência realmente usa (validado no código)

O bot **não** usa comandos `/start` etc. O app fala com o bot por **inline queries**
(`FenixRepository.kt`):

| Função | Query inline | Resultado |
| --- | --- | --- |
| Catálogo | `catalog_v2=` (fallback `catalog=`) | `InlineQueryResultDocument`: `description` = versão, documento = JSON |
| Streams de filme | `streams_mv={tmdb_id}&t={ts30}` | documentos/vídeos com arquivo Telegram |
| Streams de episódio | `streams_ep={series_id}&s={season}&e={episode}&t={ts30}` | documentos/vídeos |
| Temporadas | `at2={series_id}&t={ts30}` (fallback `at=`) | artigos `fs_{id}` |
| Episódios | `ae={season_id}&t={ts30}` + offset (páginas de 50) | artigos `fe_{id}` |
| Próximo episódio (lote) | `sb={series:s:e,...}&t={ts30}` | artigos `sb_{id}` |

`ts` = `unix_time / 30`. O app tenta de novo em erro/lista vazia (4–5 vezes, 800–1000ms).
O backend usa os mesmos prefixos e a mesma lógica de retry/fallback. Nenhum comando ou
capacidade foi inventado.

O streaming do app usa download parcial por offset/limit (TDLib `DownloadFile`) e um
proxy HTTP local com Range. O backend faz o mesmo via `upload.getFile` por faixas
alinhadas, usando `iter_download` do grammers em blocos de 256 KiB.

## Estrutura

- `src/telegram.rs` — sessão MTProto, login, inline query, download parcial/full.
- `src/catalog.rs` — sincronização e parse do catálogo (`catalog_v2=`).
- `src/selection.rs` — seleção de arquivos (streams, temporadas, episódios, próximo).
- `src/subtitles.rs` — cliente Wyzie Subs (`sub.wyzie.io`), cache em memória, priorização `pt-BR`/`pt` e normalização WebVTT.
- `src/streaming.rs` (handler em `src/api.rs`) — proxy HTTP com Range e HEAD.
- `src/db.rs` — SQLite (catálogo + tokens de stream), WAL.
- `src/auth.rs` — Bearer com comparação em tempo constante.
- `src/range.rs` — parser de `Range` (testado).
- `deploy/` — unit systemd e exemplo de env.

## API

Autenticação: `Authorization: Bearer <FENIX_API_KEY>` em todas as rotas `/api/*`.
`GET /health` é público e não mostra segredos. `/stream/{token}` usa token aleatório
de 48 hex (capacidade) porque players costumam não enviar headers customizados.

- `GET /health`
- `GET /api/catalog`
- `POST /api/catalog/sync`
- `GET /api/search?tmdb_id=123&type=movie|series` — disponibilidade/classificação no catálogo
- `GET /api/movies/{tmdb_id}/streams`
- `GET /api/movies/{tmdb_id}/subtitles` — legendas Wyzie Subs (`pt-BR`, `pt`, `en`, `es`, `de`, `fr`) para filmes
- `GET /api/series/{series_id}/streams/{season}/{episode}`
- `GET /api/series/{series_id}/subtitles/{season}/{episode}` — legendas Wyzie Subs para episódios de séries
- `GET /api/subtitles/file/{token}` — entrega da legenda normalizada em `text/vtt` com cache em memória
- `GET /api/series/{series_id}/seasons`
- `GET /api/seasons/{season_id}/episodes?offset=0`
- `GET /api/series/{series_id}/next?season=1&episode=1`
- `GET|HEAD /stream/{token}` — Range `bytes=start-end`, `bytes=start-`, `bytes=-n`; 206/416
- `GET /api/anime/movies/{tmdb_id}/streams?title=...` — HiAnime → AllAnime/Miruro fallback, normalizado
- `GET /api/anime/series/{series_id}/streams/{season}/{episode}?title=...`
- `GET /api/anime/resolve?q=...&tmdb_id=...` — metadados (mal_id, ids de provedor)
- `GET /api/anime/skip-times/{mal_id}/{episode}` — AniSkip (`introStart`/`introEnd` + `op`/`ed`)
- `GET /api/admin/logs?limit=100` — logs estruturados autenticados, sem segredos
- `GET|HEAD /stream/hls/{token}` — proxy HLS com reescrita/assinatura e headers upstream
- `GET|HEAD /stream/vtt/{token}` — proxy de legendas VTT/SRT (prioridade pt-BR)

## Anime

O frontend SolidJS é publicado como assets estáticos no Cloudflare Worker; o
backend Rust na VPS kora resolve HiAnime (primário), AllAnime/ani-cli e Miruro
(fallback automático), AniSkip, proxy HLS/VTT e logs. Detalhes de arquitetura,
alternativas, configuração e limitações em [docs/ANIME.md](docs/ANIME.md) e
[deploy/CLOUDFLARE.md](deploy/CLOUDFLARE.md).

## Rodar

```bash
cargo test
cargo build --release
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... FENIX_DATA_DIR=/var/lib/fenixplayer \
  ./target/release/fenixplayer login      # uma vez, interativo (telefone/código/2FA)
./target/release/fenixplayer status
./target/release/fenixplayer serve
```

`login` grava a sessão em `telegram-session.db` via grammers (SQLite). Nada é impresso
nem salvo em texto plano além da sessão MTProto no diretório de dados.

## Decisões, dependências, limitações e bloqueios

Ver [docs/DECISIONS.md](docs/DECISIONS.md).
