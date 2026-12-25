# Cloudflare Preview — `preview`

Esta branch deve ser configurada como **Preview branch** do Worker existente
`matflix`. Ela não cria um Worker novo e não deve ser publicada com
`wrangler deploy` manualmente, porque esse comando sem o ambiente do painel
pode atingir Production.

## Build do preview

- Branch: `preview`
- Root directory: `web`
- Build command: `pnpm install --frozen-lockfile && pnpm build`
- Preview command: `npx wrangler preview`
- Production deploy command: `npx wrangler deploy` (não usar na branch `preview`)
- Backend Rust: não publicar nesta branch; o frontend usa o backend já existente
  em `https://api.ascenda.digital`.

O link de preview é gerado pela integração Git do Cloudflare depois do push da
branch. A branch de produção continua sendo `cloudflare-worker`.

## Variables — preencher na coluna Preview

| Tipo | Nome | Valor de Preview |
|---|---|---|
| Variable | `AUTH_DISPLAY_NAME` | `Mateus` |
| Variable | `AUTH_USER` | `mateus` |
| Variable | `FENIX_BASE` | `https://api.ascenda.digital` |
| Variable | `TRAILER_BASE` | `https://api.ascenda.digital` |

## Secrets — copiar os mesmos valores de Production

O Cloudflare mostra esses valores como `encrypted` e não permite que o
Wrangler leia o texto original. Por isso, eles precisam ser colados na coluna
Preview pelo painel ou definidos novamente com `wrangler secret put` usando os
valores originais.

| Tipo | Nome | Valor |
|---|---|---|
| Secret | `AUTH_PASSWORD_HASH` | Mesmo valor de Production |
| Secret | `FANART_KEY` | Mesmo valor de Production |
| Secret | `FENIX_API_KEY` | Mesmo valor de Production |
| Secret | `METRICS_KEY` | Mesmo valor de Production |
| Secret | `OMDB_KEY` | Mesmo valor de Production |
| Secret | `TMDB_TOKEN` | Mesmo valor de Production |
| Secret | `TVMAZE_KEY` | Mesmo valor de Production |

## Bindings

Configure os bindings na coluna Preview com os mesmos nomes. Para um preview
que não deve alterar dados de produção, prefira namespaces/banco separados;
usar os IDs abaixo compartilha os dados de produção.

| Tipo | Nome | Binding atual |
|---|---|---|
| KV namespace | `AUTH_KV` | `AUTH_KV` |
| D1 database | `DB` | `matflix-auth` |

## Segurança

- Não commitar valores de secrets neste repositório.
- Não rodar `wrangler deploy` a partir da branch `cloudflare-worker` para testar.
- O preview deve ser validado pelo link gerado pelo Cloudflare antes de qualquer
  merge para `cloudflare-worker`.
