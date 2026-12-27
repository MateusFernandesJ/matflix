# MSFLIX no Samsung Smart TV (Tizen)

Este guia descreve como compilar o site como app Tizen (.wgt) a partir da branch `tizen-app`.

## Pre-requisitos
- Node.js 18+
- `zip` no PATH
- (Opcional) Tizen Studio CLI para instalar em TV real (`tizen`, `sdb`)

## Build
```bash
bash scripts/build-tizen.sh
```
Gera `build/msflix-tizen.wgt` (pacote Tizen) a partir de `web/dist-tizen`.

## O que a build Tizen faz diferente
- Target `chrome69` (Tizen 5.5 / 2020) para compatibilidade com TVs antigas.
- `base: "./"` para carregar assets via `file://`.
- Sem sourcemaps, minificado.
- Remove service worker (Tizen gerencia cache).
- Reaproveita o modo TV existente (`web/src/tv/`) e a navegacao por controle remoto (`web/src/tv/remote.ts`, tecla 10009 = voltar).

## Instalar em uma TV
Com Tizen Studio CLI:
```bash
sdb connect <IP_DA_TV>
tizen install -n build/msflix-tizen.wgt -t <DEVICE_ID>
```
Ou via Tizen Studio (Project > Build Signed Package).

## Ajustes de performance para TV
- Lazy load de `hls.js` (ja implementado em `player.tsx`).
- Evite `backdrop-filter` em areas grandes (ver `AGENTS.md`).
- Teste em Tizen 5.5 (Chromium M69) com `tizen-sim` ou dispositivo real.
- O `required_version` esta em `5.5`; para suportar Tizen 4.0 (2018) mude para `4.0` e valide ES6.

## Notas
- O pacote inclui assets publicos (fontes, icones). Para reduzir tamanho, remova arquivos nao usados em `web/public`.
- A branch `tizen-app` parte de `preview`; sincronize com `git merge preview` quando houver novas features.
