# Decisões, dependências, limitações e testes

## Protocolo investigado (fonte: fenixplus/fenixapp)

Arquivos lidos no repo de referência: `README.md`, `FenixRepository.kt`,
`TelegramStreamingProxy.kt`, `TelegramRepository.kt`, `StreamIndex.kt`,
`TelegramClient.kt`, `DownloadWindow.kt`.

Achados que guiaram a implementação:

1. O bot é consultado só por inline query (`GetInlineQueryResults` na TDLib). Não há
   comando de bot nem endpoint HTTP próprio do bot no app.
2. Queries e formatos exatamente como descritos no README.
3. O app faz retry com backoff curto quando a inline query volta vazia ou com erro.
4. Catálogo é um JSON pequeno com ids TMDB e classificação etária. O app baixa o
   documento inteiro para atualizar (por isso o backend permite download full apenas
   para o catálogo, com teto de 8 MiB; arquivos de vídeo nunca passam por `download_full`).
5. Streaming é leitura parcial por offset/limit + proxy HTTP local com Range. O app
   aquece índices (Cues/MKV, moov/MP4). O backend **não** implementa o warmup de índice
   ainda: entrega Range sob demanda, sem transcodificação e sem baixar o arquivo inteiro.
6. Qualidade é detectada a partir de descrição/nome (regex do app); dimensões de vídeo
   não são lidas do TL neste base.

## Decisões

- **Rust + Axum 0.8 + Tokio**, **grammers 0.12** (MTProto puro em Rust, sessão de
  usuário armazenada em SQLite) em vez de TDLib (C++ pesado para VPS com 946 MiB).
- **SQLite**: `rusqlite` (link dinâmico no `libsqlite3`) para catálogo e tokens;
  `grammers-session` usa `libsql` para a sessão MTProto. O link "bundled" do rusqlite
  foi removido porque duplicava símbolos `sqlite3_*` com o `libsql-ffi`.
- **Memória baixa**: stream lê blocos de 256 KiB; limite de 4 streams simultâneos
  (semáforo); build `opt-level = "z"`, LTO, strip (binário 3,8 MB).
- **Zero transcodificação**: o proxy repassa bytes originais com `Content-Type` do
  documento e `Accept-Ranges: bytes`.
- **Autenticação**: Bearer key em `/api/*`, comparada por SHA-256 em tempo constante.
  A chave fica apenas no env file 640 root:fenixplayer. Logs não incluem chave, hash,
  API hash, código ou telefone.
- **Stream tokens**: 24 bytes aleatórios (hex) salvos em SQLite; TTL 6h e limpeza
  periódica. O endpoint `/stream/{token}` aceita GET/HEAD e Range único.
- **Referência de arquivo do bot expira**: antes de streamar, se a seleção tem mais de
  30 min, o backend repete a mesma query lógica e atualiza o documento do mesmo `file_id`.
- **Build fora da VPS**: a VPS tem 260 MiB de RAM livre e sem rustc/cargo/git; compilar
  lá arriscava OOM (earlyoom ativo). Build feito em Fedora x86_64 e binário copiado
  para `/opt/fenixplayer`; fontes arquivadas no mesmo diretório.
- **systemd**: unit com usuário dedicado `fenixplayer`, `ProtectSystem=strict`,
  `StateDirectory=fenixplayer`, `MemoryMax=256M`, `Restart=on-failure`.
- **Legendas Wyzie Subs (filmes e séries)**:
  - O backend consulta `https://sub.wyzie.io/search` com `WYZIE_API_KEY` (somente no servidor,
    nunca exposta ao browser nem aos logs), usando IMDb (`tt...`) quando disponível e fallback
    para TMDB ID, solicitando `pt-BR,pt,en,es,de,fr` em `srt,vtt`.
  - Priorização e normalização server-side: ordena `pt-BR` > `pt` > `en` > `es` > `de` > `fr`,
    prefere legendas não-machine/não-SDH, força `to=vtt` na URL de download e entrega um token
    opaco `/api/subtitles/file/{token}` com cache em memória (busca e VTT), limite de 2 MiB e
    timeout configurável (`WYZIE_TIMEOUT_MS`, padrão 4000 ms). Se a Wyzie falhar ou a chave não
    estiver configurada, a API retorna lista vazia com status `unavailable`/`disabled` sem
    bloquear a reprodução do vídeo.
  - O player SolidJS carrega a legenda VTT sob demanda via `fetch` autenticado + `Blob` URL
    (`text/vtt`) em `<track>` nativo do `<video>`, mantendo sincronia nativa com `currentTime`
    e sem exigir `crossorigin="anonymous"` nos streams existentes. Anime permanece fora do
    escopo (`subtitles_url` omitido quando `anime=1`).

## Dependências

- `axum`, `tokio`, `serde`, `serde_json`, `rusqlite` (system sqlite), `grammers-client`,
  `grammers-session` (sqlite-storage), `grammers-tl-types`, `async-stream`, `futures`,
  `bytes`, `rand`, `hex`, `sha2`, `tracing`, `tracing-subscriber`, `anyhow`, `thiserror`.

## Limitações conhecidas

- Sem login Telegram válido o serviço sobe em modo degradado: `/health` mostra
  `telegram_ready:false`; rotas `/api/*` que precisam do bot retornam 503
  `telegram_unavailable`.
- Busca textual não existe no protocolo do bot. `/api/search` só consulta o catálogo
  por TMDB id; títulos/metadados exigiriam TMDB, fora do escopo do app de referência.
- Apenas um Range por requisição (múltiplos ranges usam o primeiro).
- Sem warmup de índice MKV/MP4 (Cues/moov) do app; sem cache em disco de vídeo.
- Sem CDN redirect (grammers usa `cdn_supported=false`; se a API pedir CDN, vira erro).
- 2FA no login CLI lê a senha do stdin sem ocultar eco (rodar em terminal privado).
- VPS não tem proxy reverso configurado para esse serviço; bind em 127.0.0.1:8090.

## Testes executados

- `cargo test`: 15 testes (parser Range, notação de episódios, qualidade, catálogo,
  comparação de chave). Todos passaram.
- Smoke test local do binário release: `/health` 200, `/api/catalog` 401 sem Bearer,
  200 com Bearer, `/stream/<token inválido>` 404, RSS idle ~6 MB.
- Na VPS: checagem de serviço/systemd e `/health` via localhost (ver relatório final).

## Bloqueios técnicos

1. **Credenciais Telegram ausentes**: não há `TELEGRAM_API_ID`/`TELEGRAM_API_HASH`
   na VPS nem sessão de usuário. Sem isso não é possível validar login MTProto,
   inline queries no `@fenixplayerbot` nem streaming real.
2. **Validação live do protocolo**: após fornecer credenciais, rodar `fenixplayer login`
   como usuário `fenixplayer`, depois testar `/api/catalog/sync`, `/api/movies/.../streams`
   e um Range real em `/stream/{token}`.
