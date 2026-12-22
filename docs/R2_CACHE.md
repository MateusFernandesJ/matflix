# Cache Híbrido de Vídeo no Cloudflare R2

Implementação backend Rust (`src/r2_cache.rs`, `src/config.rs`, `src/db.rs`, `src/api.rs`, `src/main.rs`), Worker Cloudflare (`web/worker/index.js`) e frontend (`web/src/player.tsx`, `web/src/cache-client.ts`, `web/src/app.tsx`) para cache de clipes em bucket **privado** do Cloudflare R2 (API S3-compatible assinada via AWS SigV4), preservando pass-through na origem em cache miss e mantendo filmes, séries e anime funcionais sem expor credenciais ao navegador.

## Arquitetura, Fluxo e Segurança

1. **Bucket privado / zero credenciais no browser**:
   - Toda comunicação com o R2 ocorre exclusivamente na VPS (`fenixplayer`), assinada no servidor com AWS SigV4 (`HMAC-SHA256` sobre HTTPS).
   - O navegador nunca recebe `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_BUCKET`, URLs pré-assinadas ou chaves internas do bucket.
   - Os streams retornam apenas tokens opacos (`cache_token`, 48 caracteres hexadecimais aleatórios) ligados no SQLite (`r2_streams`).

2. **Isolamento multiusuário estrito**:
   - O Worker autentica a sessão via cookie `HttpOnly` (`samflix_session` no D1), remove qualquer query `?user=` enviada pelo navegador e injeta o cabeçalho confiável `X-Fenix-User` com o username autenticado.
   - O backend Rust lê a identidade exclusivamente de `X-Fenix-User` (`UserScope::from_headers`), ignorando `?user=`.
   - O identificador bruto nunca entra em chaves do R2 nem em logs: é convertido em hash SHA-256 truncado (`user_hash`, 16 chars hex).
   - Chaves determinísticas por `user / media / episode / stream / clip`:
     - `cache_key = sha256(user_hash | media_kind | media_id | season | episode | stream_hash)`
     - `object_key = {prefix}/u/{user_hash}/m/{media_kind}/{media_id}/e/{season}/{episode}/s/{stream_hash}/c/{clip_id}/seg_{segment_index:06}.bin`
   - Tentativas de acessar um `cache_token` pertencente a outro usuário retornam `404 Not Found`.
   - No frontend, `localStorage` separa histórico (`samflix:continue:u:{user}`), lista (`samflix:mylist:u:{user}`) e posição de retomada (`samflix:resume:u:{user}:m:{media}:id:{id}:s:{season}:e:{episode}:st:{stream}`).

3. **Conceito de Clipe Lógico (10–15 segundos ao sair do player)**:
   - **Primeiro acesso**: o stream inicia normalmente pela origem (`/stream/{token}` ou `/stream/ext/{token}`). Não há preenchimento automático durante carregamento inicial, pausa ou `timeupdate`.
   - **Ao sair do player** (`onClose`, `beforeunload`, `pagehide`, `onCleanup`):
     - O frontend salva posição atual, usuário, tipo de mídia, id, temporada, episódio e stream selecionado em `Continuar assistindo` e no `localStorage` isolado por usuário.
     - O player envia `POST /api/cache/fill/{cache_token}` com `{ position_seconds, duration_seconds, clip_duration_seconds: 12 }`.
   - **Cálculo de tamanho estimado**:
     - Bitrate estimado: `total_size / duration_seconds`.
     - Tamanho do clipe: `clamp(ceil(bitrate_bps * effective_clip_seconds), min(64 KiB, restante), min(64 MiB, restante))`, cobrindo de 10 a 15 segundos a partir da posição de saída (sem gravar sempre 6 segmentos de 4 MiB fixos).
     - Se o clipe ultrapassar `R2_CACHE_SEGMENT_BYTES`, ele é dividido em chunks contíguos vinculados ao mesmo `clip_id`.
   - **Reutilização e substituição**:
     - `register_stream` preserva `cache_token` e clipes existentes quando o mesmo usuário abre novamente o mesmo filme/episódio/stream.
     - Ao detectar cache disponível (`GET /api/cache/availability/{token}`), o player utiliza `stream.cache_playback_url` (`/api/cache/segment/{cache_token}`), que serve os bytes em `HIT` do R2 e busca da origem em pass-through para o restante.
     - Ao sair em uma nova posição, o novo clipe substitui atomicamente o clipe anterior daquele usuário/stream (removendo todos os objetos antigos no R2 e seus metadados no SQLite).

4. **Timestamps e Metadados do Clipe (`r2_clips` + `r2_segments`)**:
   - Cada clipe lógico possui um registro em `r2_clips` com:
     - `clip_id`, `cache_key`, `user_hash`, `media_kind`, `media_id`, `season`, `episode`, `stream_id`;
     - `clip_start_seconds`, `clip_end_seconds`, `total_clip_bytes`;
     - `created_at` (Unix s de criação), `updated_at` (última atualização), `last_accessed_at` (último `HIT` ou gravação), `expires_at` (`TTL`).
   - Sempre que qualquer chunk do clipe é servido via `HIT` (MP4 ou HLS), `last_accessed_at` e `expires_at` do clipe lógico são atualizados em conjunto.
   - Os segmentos individuais em `r2_segments` referenciam `clip_id` para garantir que criação, leitura e remoção ocorram sobre o clipe inteiro.

5. **Limite de 9,9 GB, Reserva Antecipada e Prioridade de Eviction**:
   - Limite de segurança operacional: `9_900_000_000` bytes (`9,9 GB`, configurável via `R2_CACHE_SOFT_LIMIT_BYTES`).
   - **Reserva atômica sob lock (`budget` mutex + `clip_locks` por `cache_key`)**:
     - Antes de baixar ou enviar qualquer byte ao R2, `reserve_for_clip` contabiliza `stored_bytes + inflight_bytes + total_clip_bytes` para o clipe inteiro.
     - Clipes em andamento são protegidos por `active_clip_ids` para nunca serem evictados durante o próprio upload.
   - **Prioridade de remoção**:
     1. Clipes expirados (`expires_at <= now`);
     2. Clipes mais antigos do **mesmo usuário** (`WHERE user_hash = ? ORDER BY last_accessed_at ASC, created_at ASC`);
     3. Fallback global por LRU (`ORDER BY last_accessed_at ASC, created_at ASC`) caso remover todo o cache do usuário atual ainda não libere espaço suficiente;
     4. Se mesmo assim não houver espaço abaixo de 9,9 GB, o novo cache é cancelado sem interromper a reprodução.
   - **Consistência R2 ↔ SQLite (zero órfãos)**:
     - Eviction e substituição deletam **todos** os objetos do clipe no R2 antes de remover os registros de `r2_segments` e `r2_clips`. Se uma deleção no R2 falhar, a limpeza no SQLite é interrompida para não gerar objetos órfãos.
     - Se o upload de um chunk falhar no meio de um clipe multi-chunk (ou falhar o commit no SQLite), todos os chunks já enviados daquele `clip_id` são revertidos via `DELETE` no R2 e a reserva em memória é liberada.

6. **Comportamento em Caso de Falha e Compatibilidade HLS**:
   - A reprodução **nunca** quebra por falha de cache: `cache falhou → continuar pela origem`.
   - Erros de consulta (`availability`), timeout, `5xx` no R2 ou falha no player disparam fallback automático para `stream.playback_url`.
   - Streams HLS (`/stream/hls/{token}`, usados em animes) mantêm a reescrita de playlists `.m3u8` intacta e cacheiam segmentos `.ts`/`.m4s` isolados por `X-Fenix-User`.

## Variáveis de Ambiente

Veja [fenixplayer.env.example](file:///mnt/dados/code/matflix-agy/deploy/fenixplayer.env.example):

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `R2_ENDPOINT` | — | Endpoint S3-compatible do R2 (`https://<account>.r2.cloudflarestorage.com`) |
| `R2_BUCKET` | — | Nome do bucket privado |
| `R2_REGION` | `auto` | Região S3 (no R2 usar `auto`) |
| `R2_ACCESS_KEY_ID` | — | Access Key ID do token R2 |
| `R2_SECRET_ACCESS_KEY` | — | Secret Access Key do token R2 |
| `R2_CACHE_ENABLED` | auto | `true` se as 4 credenciais estiverem definidas; permite desligar explicitamente com `false` |
| `R2_CACHE_KEY_PREFIX` | `v1` | Prefixo das chaves no bucket |
| `R2_CACHE_SOFT_LIMIT_BYTES` | `9900000000` | Limite máximo de segurança em bytes (`9,9 GB`) para reserva e eviction |
| `R2_CACHE_SEGMENT_BYTES` | `4194304` | Tamanho máximo de cada chunk no R2 (`64 KiB .. 64 MiB`) |
| `R2_CACHE_TTL_SECS` | `604800` | TTL de streams, clipes e segmentos em segundos (`60s .. 30d`) |
| `R2_CACHE_MAX_CONCURRENT_FILLS` | `2` | Máximo de fills assíncronos simultâneos (`1 .. 16`) |
| `R2_CACHE_FILL_ON_MISS` | `false` | Preenchimento passivo em miss (desativado por padrão; cache é criado ao sair do player) |
| `R2_CACHE_TIMEOUT_MS` | `15000` | Timeout HTTP para operações R2/origem de fill (ms) |

## Variáveis de Ambiente Frontend

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `VITE_CACHE_ENABLED` | `true` | Habilita consulta/uso de cache no player (`false` desativa) |
| `VITE_CACHE_BASE_PATH` | `/api/cache` | Prefixo dos endpoints de cache |
| `VITE_CACHE_LOOKUP_TIMEOUT_MS` | `1500` | Timeout (ms) da consulta inicial de disponibilidade antes de seguir pela origem |
| `VITE_CACHE_DEBUG` | `false` | Logs discretos de diagnóstico no console |

## Limitações Conhecidas

- **Contabilização local**: o controle de uso (`R2_CACHE_SOFT_LIMIT_BYTES`) baseia-se no índice SQLite (`r2_segments` / `r2_clips`) mantido por esta instância do `fenixplayer`; objetos gravados externamente no mesmo bucket não são contabilizados.
- **Streams externos sem `Content-Length`**: streams HTTP sem tamanho conhecido permanecem em pass-through até que um `HEAD`/`GET` revele o tamanho total.
- **Telegram ao vivo**: validações reais de download/fill contra o `@fenixplayerbot` dependem de sessão MTProto autorizada (`TELEGRAM_API_ID`/`TELEGRAM_API_HASH`).
