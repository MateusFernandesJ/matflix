# FenixPlayer SPS: instalação

## Arquitetura

- `web/`: site estático SolidJS para GitHub Pages em https://soringdev.github.io.
- Rust/Axum: API autenticada, sessão Telegram e proxy de vídeo com HTTP Range.
- ngrok: HTTPS para a API. GitHub Pages hospeda somente o frontend.

## VPS Kora (Arch Linux)

1. Instale dependências: `pacman -S --needed base-devel pkg-config openssl sqlite`.
2. Instale o ngrok:
   ```bash
   curl -fsSL https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz | tar -xz -C /usr/local/bin ngrok
   ```
3. Crie o usuário: `useradd --system --home /var/lib/fenixplayer --shell /usr/sbin/nologin fenixplayer`.
4. Copie o binário para `/opt/fenixplayer/fenixplayer` e a unit para `/etc/systemd/system/fenixplayer.service`.
5. Copie `deploy/fenixplayer.env.example` para `/etc/fenixplayer/fenixplayer.env`.
6. Preencha `FENIX_API_KEY`, Telegram e `FENIX_ALLOWED_ORIGIN=https://soringdev.github.io`.
7. Proteja segredos: `chown root:fenixplayer /etc/fenixplayer/fenixplayer.env && chmod 640 /etc/fenixplayer/fenixplayer.env`.
8. Execute o login interativo uma vez como `fenixplayer`:
   ```bash
   sudo -u fenixplayer env $(grep -v '^#' /etc/fenixplayer/fenixplayer.env | xargs) \
     FENIX_DATA_DIR=/var/lib/fenixplayer /opt/fenixplayer/fenixplayer login
   ```
9. Crie `/etc/fenixplayer/ngrok.yml` a partir de `deploy/ngrok.yml.example` e preencha o `authtoken` da conta ngrok. Proteja com `chown root:fenixplayer` e `chmod 640`.
10. Copie `deploy/fenixplayer-ngrok.service` para `/etc/systemd/system/` e rode `systemctl daemon-reload && systemctl enable --now fenixplayer fenixplayer-ngrok`.

O endereço público ngrok aparece em `journalctl -u fenixplayer-ngrok -n 50`. Configure esse endereço HTTPS no campo API Rust do SPS. Túneis gratuitos podem trocar de URL após reinício.

O serviço limita memória a 256 MB e quatro streams simultâneos. A VPS deve ter swap configurado para 1 GB RAM.

## Anime e logs (VPS)

O backend de anime roda na mesma unit `fenixplayer`: HiAnime, AllAnime, Miruro,
AniSkip, proxy HLS/VTT e `GET /api/admin/logs` (Bearer). Configure no env:
`ANIME_PROVIDERS`, `HIANIME_BASE`, `ALLANIME_API`, `ALLANIME_CLOCK_HOST`,
`ALLANIME_REFERER`, `ALLANIME_EPISODE_HASH`, `ANISKIP_BASE`, `FENIX_LOG_CAPACITY`.
Nenhuma chave extra é necessária. Ver [ANIME.md](ANIME.md).

## Frontend no Cloudflare Worker

O Cloudflare Worker serve apenas o build SolidJS (`web/wrangler.toml`, assets de
`web/dist`). O backend continua na VPS e é apontado por `VITE_API_BASE`; ajuste
`FENIX_ALLOWED_ORIGIN` na VPS para a origem do Worker. Passo a passo em
[../deploy/CLOUDFLARE.md](../deploy/CLOUDFLARE.md).

## Frontend e GitHub Pages (legado)

1. Em `web/`, execute `pnpm install` e `pnpm build`.
2. O workflow `.github/workflows/pages.yml` publica `web/dist/` em GitHub Pages a cada push na branch `main`.
3. O repositório é `SoringDev/soringdev.github.io`, público, com Pages usando GitHub Actions.
4. Abra https://soringdev.github.io, informe API HTTPS (URL do ngrok), chave Fenix e token TMDB. Dados ficam em `localStorage` deste navegador.

## Testes de produção

```bash
curl -fsS https://SEU-TUNEL.ngrok-free.app/health
curl -fsSI -H 'Range: bytes=0-1023' https://SEU-TUNEL.ngrok-free.app/stream/TOKEN
curl -fsS -H 'Origin: https://soringdev.github.io' -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: authorization' -X OPTIONS -i https://SEU-TUNEL.ngrok-free.app/api/catalog
systemctl status fenixplayer fenixplayer-ngrok
```

O segundo comando deve responder `206`, `Accept-Ranges: bytes` e `Content-Range`. Não exponha API em GitHub Pages.
