# Cache Híbrido de Vídeo no Cloudflare R2

Implementação backend Rust (`src/r2_cache.rs`, `src/config.rs`, `src/db.rs`, `src/api.rs`, `src/main.rs`) para cache segmentado em bucket **privado** do Cloudflare R2 (API S3-compatible assinada via AWS SigV4), preservando pass-through na origem em cache miss e mantendo filmes, séries e anime funcionais sem expor credenciais ao navegador.

## Arquitetura e Segurança

1. **Bucket privado / zero credenciais no browser**:
   - Toda comunicação com o R2 ocorre exclusivamente na VPS (`fenixplayer`), assinada no servidor com AWS SigV4 (`HMAC-SHA256` sobre HTTPS).
   - O navegador nunca recebe `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_BUCKET`, URLs pré-assinadas ou chaves internas do bucket.
   - Os streams retornam apenas tokens opacos (`cache_token`, 48 caracteres hexadecimais aleatórios) ligados no SQLite (`r2_streams`).

2. **Isolamento multiusuário e chaves canônicas**:
   - O escopo do usuário é extraído do header `X-Fenix-User` ou query `?user=` (fallback para `"default"`).
   - O identificador bruto nunca entra em chaves do R2 nem em logs: é convertido em hash SHA-256 truncado (`user_hash`, 16 chars hex).
   - Chaves determinísticas por `user / media / episode / stream / segment`:
     - `cache_key = sha256(user_hash | media_kind | media_id | season | episode | stream_hash)`
     - `object_key = {prefix}/u/{user_hash}/m/{media_kind}/{media_id}/e/{season}/{episode}/s/{stream_hash}/seg_{segment_index:06}.bin`
   - `media_kind` cobre `movie`, `series`, `anime_movie` e `anime_series`.
   - Tentativas de acessar um `cache_token` pertencente a outro usuário retornam `404 Not Found`.

3. **Segmentação configurável e HTTP Range**:
   - Streams com tamanho conhecido (`size_bytes`) são particionados em segmentos fixos de `R2_CACHE_SEGMENT_BYTES` (padrão `4194304` = 4 MiB; faixa `65536..=67108864`).
   - Requisições com `Range: bytes=start-end` (inclusive multi-segmento) ou `?segment=N` são atendidas combinando segmentos em `HIT` (lidos do R2 com sub-range exato) e segmentos em `MISS` (pass-through imediato da origem).
   - Cabeçalhos de resposta incluem `Accept-Ranges: bytes`, `Content-Range` (quando parcial), `Content-Length` e `X-Cache-Status` (`HIT | PARTIAL | MISS | BYPASS`).

4. **Endpoints dedicados (`/api/cache/*`, protegidos por Bearer)** e integração transparente:
   - `GET /api/cache/availability/{token}` — retorna disponibilidade (`enabled`, `total_size`, `segment_bytes`, `total_segments`, `cached_segments`, `cached_bytes`, `fully_cached`, `segments`, `requested_range_cached` opcional via `Range` ou `?segment=N`).
   - `GET|HEAD /api/cache/segment/{token}` — serve `Range` ou `?segment=N` (HIT do R2; MISS faz pass-through na origem e agenda fill assíncrono se `R2_CACHE_FILL_ON_MISS=true`).
   - `POST /api/cache/fill/{token}` — dispara preenchimento assíncrono (`202 Accepted`) aceitando JSON opcional (`{ "segment": 0, "count": 2 }`, `{ "segments": [0, 1] }` ou `{ "start_byte": 0, "end_byte": 8388607 }`, limitado a 8 segmentos por chamada).
   - **Integração transparente**:
     - `/stream/{token}` (Telegram MTProto: filmes/séries) e `/stream/ext/{token}` (MP4/MKV externo e fallback) usam o cache híbrido R2 automaticamente quando habilitado.
     - `/stream/hls/{token}` (anime/external HLS) preserva a reescrita de playlists `.m3u8` intacta e faz cache/pass-through de segmentos de mídia (`.ts`/`.m4s`) assinados.

5. **Metadados, Locks, Anti-Oversubscription e Eviction LRU**:
   - **SQLite (`r2_streams` e `r2_segments`)**: armazena `size_bytes`, `created_at`, `last_accessed` e `expires_at` (TTL configurável via `R2_CACHE_TTL_SECS`, padrão 7 dias).
   - **Singleflight**: mapa em memória por `(cache_key, segment_index)` com `Notify` garante que requisições concorrentes para o mesmo segmento não dupliquem downloads na origem nem uploads no R2.
   - **Controle de concorrência**: semáforo `fill_sem` (`R2_CACHE_MAX_CONCURRENT_FILLS`, padrão `2`) e fila limitada (`queue_sem`) protegem a RAM da VPS. Fills de Telegram usam `try_acquire_owned` no `stream_sem` para nunca disputar banda com playback ao vivo.
   - **Eviction LRU & Anti-oversubscription**: antes de baixar/gravar um segmento, o coordenador (`budget` mutex) soma `stored_bytes + inflight_bytes + needed_bytes`. Ao atingir ou ultrapassar `R2_CACHE_SOFT_LIMIT_BYTES` (padrão `9800000000` ≈ 9,8 GB), remove primeiro segmentos expirados e depois os mais antigos por `last_accessed ASC` (no R2 via `DELETE` e no SQLite) até ficar estritamente abaixo do limite. Segmentos maiores que o limite ou cenários sem espaço liberável são bloqueados antes do upload.

6. **Fallback e Logs Sanitizados**:
   - Se o R2 não estiver configurado, falhar (`5xx`/timeout), ou um objeto retornar `404`, o serviço limpa metadados obsoletos (quando `404`) e faz pass-through imediato pela origem sem interromper o player.
   - Logs estruturados via `tracing` (`r2_cache_hit`, `r2_cache_miss`, `r2_cache_fill`, `r2_cache_eviction`, `r2_cache_error`) nunca registram chaves R2, segredos, tokens, usuários brutos ou query strings de URLs externas (`?[redacted]`).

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
| `R2_CACHE_SOFT_LIMIT_BYTES` | `9800000000` | Limite soft em bytes para disparar eviction LRU |
| `R2_CACHE_SEGMENT_BYTES` | `4194304` | Tamanho de cada segmento (64 KiB .. 64 MiB) |
| `R2_CACHE_TTL_SECS` | `604800` | TTL de streams e segmentos em segundos (60s .. 30d) |
| `R2_CACHE_MAX_CONCURRENT_FILLS` | `2` | Máximo de fills assíncronos simultâneos (1 .. 16) |
| `R2_CACHE_FILL_ON_MISS` | `true` | Se `true`, cache miss dispara fill em background |
| `R2_CACHE_TIMEOUT_MS` | `15000` | Timeout HTTP para operações R2/origem de fill (ms) |

## Limitações Conhecidas

- **Contabilização local**: o controle de uso (`R2_CACHE_SOFT_LIMIT_BYTES`) baseia-se no índice SQLite (`r2_segments`) mantido por esta instância do `fenixplayer`; objetos gravados externamente no mesmo bucket não são contabilizados.
- **Streams externos sem `Content-Length`**: streams HTTP sem tamanho conhecido permanecem em pass-through até que um `HEAD`/`GET` revele o tamanho total.
- **Telegram ao vivo**: validações reais de download/fill contra o `@fenixplayerbot` dependem de sessão MTProto autorizada (`TELEGRAM_API_ID`/`TELEGRAM_API_HASH`).
