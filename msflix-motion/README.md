# MSFLIX Motion

Animações do logo MSFLIX para Solid + TypeScript + Vite. CSS puro, sem biblioteca de animação.

## Usar no seu projeto
Copie a pasta `src/kit` para o seu `src/`.

```tsx
import { MSLogo, MSLoader, MSSkeleton, seasonalVariant } from './kit'

// entrada + repouso
<MSLogo variant={seasonalVariant()} intro="cascade" idle={['shine']} width="min(80vw, 420px)" />

// buffering do player: só aparece se passar de 250 ms
<Show when={buffering()}>
  <MSLoader kind="ring" delay={250} />
</Show>

// progresso real (0..1)
<MSLoader kind="bar" progress={loaded() / total()} />

// Suspense / rotas lazy
<Suspense fallback={<MSLoader kind="wave" fullscreen />}>...</Suspense>

// catálogo carregando
<MSSkeleton count={12} />
```
No Solid 2, `Suspense` se chama `Loading`.

Eventos do `<video>` para o buffering: `onWaiting` liga, `onPlaying` e `onCanPlay` desligam.

A entrada roda ao montar. Para repetir, remonte: `<Show when={chave()} keyed>{() => <MSLogo intro="zoom" />}</Show>`.

## PWA
1. Splash antes do JavaScript: cole `src/kit/boot-splash.html` dentro de `<div id="root">` no `index.html` e faça `root.textContent = ''` antes do `render()` (veja `src/main.tsx`).
2. Offline e instalação: veja `vite.config.ts` (`vite-plugin-pwa`). Os ícones estão em `public/icons` (incluindo o maskable).
3. O `boot-splash.html` é a tela do seu app enquanto carrega. A splash nativa do sistema é gerada a partir do manifest.

## Solid 1.9 ou 2.x
O kit funciona nos dois. O site de demonstração usa Solid 1.9. No Solid 2, use `vite-plugin-solid@next`, `@solidjs/web` e `jsxImportSource: "@solidjs/web"`.

## Desempenho
- Os efeitos em loop animam só `transform` e `opacity`. Sem timers nem `requestAnimationFrame`.
- `trace` (traço neon) repinta o contorno durante uns 2 s. Use em splash, não na home.
- Se o logo for o maior elemento da tela (LCP), use `intro="none"`: entradas começam invisíveis e atrasam essa métrica.
- `halo` usa uma cópia desfocada do logo, que gasta mais memória de vídeo. Evite em listas.
- Com "reduzir movimento" ativado no aparelho, o logo fica parado e o loader apenas pulsa.

## Rodar o seletor
`npm install`, `npm run dev`, `npm run build`, `npm run preview`.

## Logos
`public/logos` tem os seus três SVGs sem modificação. `src/kit/logos.ts` é gerado a partir deles (mesmos paths, cores, filtro), separando cada letra e o gorro em camadas.
