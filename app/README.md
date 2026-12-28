# App MSflix (Capacitor)

Shell nativo do app Solid.js que está em `../web`. O app não duplica o código
da interface: ele carrega o site publicado em `https://filme.ascenda.digital/`
dentro do WebView do Capacitor.

Isso é necessário porque o worker de autenticação só aceita chamadas `/api/*`
com `Origin` do próprio site e usa cookie de sessão `HttpOnly; SameSite=Lax`.
Abrir o bundle local (`http://localhost`) quebraria login e API sem mudar o
worker.

## Rodar

```bash
cd app
pnpm install
pnpm exec cap sync            # copia ../web/dist e sincroniza os projetos nativos
pnpm open:android            # Android Studio
pnpm open:ios                # Xcode (macOS)
```

`pnpm sync` também gera o build do site em `../web` antes de sincronizar.

## Navegação no Android

- O botão voltar do sistema nunca fecha o app: o `MainActivity` avisa o Solid
  por evento (`msflix:hardware-back`) e ele fecha folhas/player/detalhe ou volta
  uma tela; na home, não faz nada.
- Deslizar para o lado nas abas raiz troca entre Início, Buscar e Minha MSFLIX.
  O gesto ignora carrosséis horizontais (`m-rail`, `m-chips`), formulários e
  folhas.

## Downloads em segundo plano

No app Android, o download de filmes usa o plugin nativo `MsDownload`
(`android/.../MsDownloadPlugin.java`), registrado em `MainActivity`. Ele entrega
o arquivo ao `DownloadManager` do sistema com o cookie de sessão do WebView:
o download continua com o app fechado, mostra notificação de progresso, grava
direto no disco e retoma em falhas de rede. Os arquivos ficam em
`Android/data/digital.ascenda.msflix/files/Download/` e aparecem na seção
"Baixados" de Minha MSFLIX. O botão "Assistir" abre o player nativo
`MsPlayerActivity` (dentro do app, usando o arquivo local). Enquanto há um
download ativo, uma bolinha com o progresso aparece no topo das telas mobile.

O botão "Baixar" fica nos detalhes do filme, logo abaixo de "Assistir".

> Offline: o shell do app ainda carrega o site publicado
> (`https://filme.ascenda.digital/`), então abrir o app sem internet não
> carrega a interface nem a tela Minha MSFLIX. O player de um arquivo já
> baixado é local, mas é preciso chegar até o botão "Assistir" com o app já
> aberto. Para abrir o app offline seria preciso publicar o bundle local e
> liberar CORS/CSRF/`SameSite=None` no worker.

A página web detecta o app pelo bridge do Capacitor e chama o plugin; no
navegador/PWA o próprio navegador faz o download. O backend Rust aceita
`?download=1&name=arquivo.mp4` nos streams progressivos e responde
`Content-Disposition: attachment`; streams HLS não são suportados para download
(retornam 400 e o frontend escolhe uma fonte progressiva).

O plugin iOS ainda não foi implementado (o ambiente de build não tem Xcode).

## Publicar mudanças do site no app

As telas móveis novas (`web/src/mobile/`) entram no app depois do deploy do
worker/site em `https://filme.ascenda.digital/`. Para usar um bundle local em
vez da URL publicada, o worker precisa liberar o `Origin` do Capacitor no CSRF,
responder CORS com credenciais e usar `SameSite=None; Secure` no cookie de
sessão.
