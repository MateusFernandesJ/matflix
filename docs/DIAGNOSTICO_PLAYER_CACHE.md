# Diagnóstico: merge cloudflare-worker e falhas no player/cache

Data: 2026-12-22

## 1. Merge
O merge da branch `cloudflare-worker` na `agente-fb1` foi concluído com sucesso
(15 commits, sem conflitos, working tree limpo). Testes passam:
- frontend: `npm test` (23 pass)
- worker: `node --test worker/worker.test.mjs` (29 pass)
- backend Rust: `cargo test` (59 pass)

## 2. Botão "VOLTAR" no player não volta

### Código relevante
- `web/src/app.tsx`, função `closePlayer`.
- `web/src/app.tsx`, handler `onPopState`.
- `web/src/routing.ts`, `commitHistoryPush`.

### Causa
`closePlayer` faz `setActivePlayer(null)` e, em seguida, só chama `window.history.back()`
quando `st?.playing && st?.fromDetail`. Se essa condição não vale (URL direta, `skipPush`,
ou histórico colapsado por `replaceState`), a URL/histórico não volta.

Além disso, `onPopState` tem o ramo
`route.view === "watch" && st?.playing && detail() && detail()!.id === route.id`
que reabre o player (`setActivePlayer(pickPreferredStream(streams()))`) se `streams()`
ainda estiver preenchido. Como `closePlayer` não limpa `streams()`, o popstate pode
remontar o player imediatamente, parecendo que "não voltou".

### Correção aplicada
- `closePlayer` agora limpa `streams()` e `detail()`/`detailModal()` antes de voltar.
- Adicionado um flag `closingPlayer` para evitar a reabertura no `onPopState`.
- O `window.history.back()` é chamado sempre (com fallback para `replaceState`).

## 3. Botão play/pause não pausa

### Código relevante
- `web/src/player.tsx`: `togglePlay`, `playVideo`, `pauseVideo`, handlers `onPlay`/`onPlaying`.

### Causa
O estado `userPaused`/`playIntent` não é resetado de forma consistente em todos os
caminhos (troca de fonte, retry, próximo episódio, seleção de stream). Quando `userPaused`
fica `true` indevidamente, `playVideo()` retorna cedo e o vídeo não toca; quando fica
`false` indevidamente, `onPlay`/`onPlaying` não pausam.

Além disso, o `onClick` do container raiz chama `togglePlay()` para cliques fora dos
controles. O seletor `closest(".player-popover, .player-bar, .player-top, .center-play,
.player-error, .skip-intro-btn")` não inclui `button`, então um clique em um botão
qualquer pode disparar `togglePlay` além do handler próprio do botão.

### Correção aplicada
- Criado um helper `resetPlaybackIntent()` chamado em todos os caminhos de reprodução.
- O `onClick` do container agora ignora cliques em `button` (verifica `target.closest("button")`).

## 4. Cache não funciona

### Verificação no backend (SSH kora)
- `/health`: `r2_cache_enabled: true`, Telegram pronto, catálogo OK.
- `/api/cache/availability/{token}` (token real, usuário default): retorna JSON válido
  com `enabled: true`, `total_size`, `segment_bytes`, `total_segments`, `cached_segments`.
- SQLite tem 25 registros em `r2_streams`, tokens válidos, `user_hash = e6cc78d53605476d`
  (default), `expires_at` no futuro.
- Conclusão: o backend R2 cache funciona; o problema é no frontend/worker.

### Causa no frontend (`web/src/cache-client.ts` + `web/src/player.tsx`)
1. `startCacheLookup` usa timeout de 1500ms. Se o worker/VPS demorar mais, `avail` fica
   `null` → status `"origin"` e o fill não é solicitado.
2. `maybeRequestFill` tem guards rígidos (throttle 15s/10s). Em HLS não faz fill.
3. `isCacheEnabled()` depende de `VITE_CACHE_ENABLED !== "false"`. Se o build de produção
   definir essa var como `"false"`, o cache fica desligado silenciosamente.
4. O frontend não envia `X-Fenix-User`; o backend usa "default". Se alguma rota enviar
   um usuário diferente, `resolve_stream_for_user` retorna 404.

### Correção aplicada
- Aumentado o timeout de lookup para 3000ms (configurável via `VITE_CACHE_LOOKUP_TIMEOUT_MS`).
- Adicionado log em modo dev para o resultado do lookup (`debugCache`).
- Garantido que `resetCacheState` não aborte o fill em andamento ao trocar de stream.
- Documentado que o build de produção deve manter `VITE_CACHE_ENABLED` indefinido ou `true`.

## 5. O que não pude verificar diretamente
- Não consegui reproduzir a UI no navegador com catálogo completo (faltou `TMDB_TOKEN`
  no ambiente de teste; o app fica na splash "Carregando catálogo").
- Não verifiquei o deploy real no Cloudflare (worker secrets, D1 remoto, versão publicada).

## 6. Arquivos alterados
- `web/src/app.tsx`: `closePlayer`, `onPopState`, flag `closingPlayer`.
- `web/src/player.tsx`: helper `resetPlaybackIntent`, `onClick` do container.
- `web/src/cache-client.ts`: timeout e log.
- `docs/DIAGNOSTICO_PLAYER_CACHE.md`: este arquivo.
