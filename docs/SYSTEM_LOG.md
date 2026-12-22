# Log do sistema — SAMFLIX

Documento de referência para quem opera e desenvolve o SAMFLIX. Descreve onde cada
componente grava log, quais níveis e tags existem, o que nunca pode aparecer e como
consultar. (Espelho de `.worktree-cloudflare/docs/SYSTEM_LOG.md`.)

## Visão geral

O sistema tem quatro fontes de log independentes:

| Fonte | Onde roda | Mecanismo | Destino |
| --- | --- | --- | --- |
| Trailer API (Go) | VPS kora (`/opt/trailer-api/tmdb`) | `log.Printf` / `log.Fatal` da stdlib | stdout → journald (systemd) |
| FenixPlayer (Rust) | VPS kora (`/opt/fenixplayer/fenixplayer`) | `tracing` + `tracing-subscriber` (EnvFilter) | stdout → journald (systemd) |
| Worker `matflix` (JS) | Cloudflare Workers | `console.error` / `console.log` | Workers Logs (dashboard e `wrangler tail`) |
| Sistema da VPS | kora (Arch Linux) | journald, timers, sshd | journald / `/var/log` |

Não há agregador central. Cada fonte é consultada no seu próprio destino.

## 1. Trailer API (Go) — `trailer-api.service`

- Binário: `/opt/trailer-api/tmdb`
- Unit: `/etc/systemd/system/trailer-api.service`
- Bind padrão: `:8080` (env `TMDB_BIND`)
- Formato: linha única, timestamp do Go (`2006/01/02 15:04:05`) + mensagem.

### Tags de log

| Tag | Significado |
| --- | --- |
| `[JS CACHE HIT]` / `[JS CACHE MISS]` | cache em RAM do `base.js` do YouTube |
| `[EXTRACT]` | início da extração de URL de stream |
| `[STREAM URL]` | URL direta obtida (Innertube) |
| `[EXTRACT TOTAL]` | tempo total de extração |
| `[FALLBACK]` | Innertube falhou; tentando yt-dlp (ou desativado) |
| `[YT-DLP]` | tentativa de estratégia yt-dlp falhou |
| `[CACHE HIT]` | stream URL em cache (TTL 2h) |
| `[REQUEST TOTAL]` | tempo total da requisição de extração |
| `[STREAM ERROR]` | falha ao obter URL (resposta 502) |
| `[PROXY EXTRACT ERROR]` | falha na extração durante proxy de vídeo |
| `[PROXY FETCH ERROR]` | falha ao buscar upstream do YouTube |
| `[PROXY STREAM]` | início do proxy de vídeo (status/range/content-type) |
| `[PROXY COPY ERROR]` | erro ao copiar bytes para o cliente |
| `[THUMB]` / `[THUMB COPY ERROR]` | thumbnail do YouTube |
| `[PREFETCH OK]` / `[PREFETCH ERROR]` / `[PREFETCH COMPLETE]` | prefetch de URLs |

### Consulta

```bash
sudo journalctl -u trailer-api.service -f
sudo journalctl -u trailer-api.service --since "1 hour ago"
sudo journalctl -u trailer-api.service -g "EXTRACT ERROR|FALLBACK|YT-DLP"
```

### Configuração relevante

- `DISABLE_YTDLP=true` ou `YTDLP_ENABLED=false`: desativa fallback yt-dlp.
- `YOUTUBE_COOKIES` / arquivo `cookies.txt`: cookies do YouTube (nunca logados).
- `YT_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`: proxy residencial.
- `TMPDIR`: diretório temporário (default do sistema; em produção `/var/lib/trailer-api/tmp`).
- `TMDB_BIND`: endereço de bind (default `:8080`).

## 2. FenixPlayer (Rust) — `fenixplayer.service`

- Binário: `/opt/fenixplayer/fenixplayer`
- Unit: `/etc/systemd/system/fenixplayer.service`
- Bind: `127.0.0.1:8090`
- Mecanismo: `tracing` com `tracing-subscriber` e `EnvFilter`.
- Nível controlado por `RUST_LOG` (default definido na unit; ex.: `info`).

### Eventos

| Nível | Evento | Campos |
| --- | --- | --- |
| INFO | `fenixplayer listening` | `bind` |
| WARN | `telegram unavailable, starting degraded` | erro |
| INFO | `removed {n} expired stream selections` | `n` |
| WARN | `selection refresh failed` | erro |
| WARN | `stream interrupted` | erro |
| INFO | `server_started` | `bind` |
| INFO | `anime_provider_success` | provedor, ids, contagem de streams |
| WARN | `anime_provider_failed` / `anime_provider_empty` | provedor, motivo curto |
| WARN | `anime_all_providers_failed` | ids |
| INFO | `aniskip_resolved` | `mal_id`, episódio, `found`, `intro` |
| WARN | `hls_upstream_failed` / `vtt_upstream_failed` | status HTTP |

Esses eventos também ficam no ring buffer sanitizado de `GET /api/admin/logs`
(Bearer obrigatório). Nenhum detalhe inclui query string de URL, token de stream,
legenda, API key ou header de autorização.

### Consulta

```bash
sudo journalctl -u fenixplayer.service -f
sudo journalctl -u fenixplayer.service -p warning
RUST_LOG=debug sudo systemctl restart fenixplayer.service
```

## 3. Worker `matflix` (Cloudflare)

- Código: `.worktree-cloudflare/web/worker/index.js`
- Log: `console.error("worker error", error)` no `catch` de `handleRequest`.
- Demais erros são retornados ao cliente como JSON `{ error }` sem stack trace.
- Consulta em tempo real:
  ```bash
  cd web && npx wrangler tail matflix
  ```
- No dashboard Cloudflare: Workers → matflix → Logs.

### Eventos relevantes (respostas HTTP)

- `401` sem sessão / sessão expirada / usuário desativado.
- `403` usuário não-admin tentando acessar `/api/admin/*`.
- `429` rate limit de login (8 falhas em 10 min por IP) ou admin (60 req/min por IP).
- `502` upstream (TMDB, Fenix, trailer, Fanart, OMDb, TVMaze, métricas VPS) indisponível.
- `503` chave não configurada (Fanart/OMDb/METRICS_KEY) ou API de vídeo não configurada.

### Rotas Admin (`#/admin`)

- Usuários e sessões armazenados no Cloudflare D1 (`DB`, tabelas `users` e `sessions` em `web/migrations/0001_init_auth.sql`), com `session_version` e apenas `token_hash` (SHA-256) + `public_id` opaco persistidos.
- `AUTH_KV` permanece apenas para `admin:logs` temporariamente; login, criação/edição/exclusão de usuário e revogação de sessões usam exclusivamente D1.
- Mutações administrativas validam `Origin`/`Sec-Fetch-Site` (CSRF) e `DELETE /api/admin/users/:username` exige reautenticação por senha do admin.
- Métricas da VPS coletadas em `GET /api/video?metrics=1` no trailer API Go (`tmdb/main.go`), protegidas por `X-Metrics-Key` / `Bearer`.

## 4. Sistema da VPS (kora)

- journald: logs de todos os serviços.
- Timer de limpeza: `trailer-api-tmp-cleanup.timer` / `.service`.
- SSH: `/var/log/auth.log` ou journald (`sshd`).
- Túnel residencial: units de usuário `ytproxy.service` e `kora-tunnel.service` (linger ativo).

### Consulta

```bash
sudo journalctl -u trailer-api-tmp-cleanup.service --since today
systemctl --user status ytproxy.service kora-tunnel.service
journalctl --user -u kora-tunnel.service -f
```

## Política de redação (obrigatória)

Nenhum log pode conter:

- Chaves de API (TMDB, Fenix, Fanart, OMDb).
- Hash de senha (`AUTH_PASSWORD_HASH`) ou senha em claro.
- Token de sessão (`samflix_session`) ou token de stream.
- Código/telefone do Telegram, API hash.
- Cookies do YouTube com valor (apenas presença/ausência pode ser logada).

Logs do Go usam apenas IDs de vídeo (11 chars) e tempos. Logs do Rust não incluem chave.
O Worker nunca loga corpo de requisição nem cookie.

## Retenção

- journald: conforme configuração do sistema (padrão do Arch, geralmente persistente em `/var/log/journal`).
- Workers Logs: conforme plano Cloudflare (tail em tempo real; histórico limitado).
- Não há rotação customizada configurada além do journald padrão.

## Correlação

Não existe ID de requisição compartilhado entre frontend, worker, kora e trailer API.
Para correlacionar, use timestamp + ID de vídeo (trailer) ou TMDB id (catálogo).

## Solução de problemas comuns

| Sintoma | Onde olhar |
| --- | --- |
| Login 429 | Worker logs / journald (IP) |
| Trailer 502 | `trailer-api.service` (fallback/yt-dlp) |
| Catálogo vazio | Worker logs (TMDB) + `fenixplayer.service` |
| Vídeo não inicia | `trailer-api.service` `[PROXY ...]` |
| /tmp cheio | timer `trailer-api-tmp-cleanup` |
| SSH lento | `UseDNS no` na unit sshd |
