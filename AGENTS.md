# AGENTS.md: Frontend do MSFLIX

Instruções obrigatórias para qualquer agente de IA que trabalhe neste repositório.
Stack: Solid.js, TypeScript e Vite. PWA responsiva de streaming.

Duas metas valem em toda tarefa: **fidelidade visual ao Stitch** e **performance**.

---

## 0. Antes de escrever código

1. Leia o `package.json` e confirme a versão do `solid-js`. A API muda entre 1.x e 2.x. Não misture as duas e não atualize a versão sem pedido.
2. Leia `design/DESIGN.md` e abra o `screen.png` e o `code.html` da tela em questão.
3. Procure componentes, tokens e utilitários existentes antes de criar novos.
4. Se faltar a referência da tela, **pare e peça**. Não invente o design.

Estrutura esperada das referências:

```
design/
  DESIGN.md
  stitch/
    home/      screen.png  code.html
    detalhes/  screen.png  code.html
    player/    screen.png  code.html
```

Nunca edite arquivos dentro de `design/`.

---

## 1. Fidelidade visual ao Stitch

### Fonte da verdade
- `screen.png` manda na aparência.
- `DESIGN.md` manda nos tokens (cores, tipografia, espaçamento, raios, sombras).
- `code.html` é referência de estrutura e valores. **Não copie como código final.**
- Se houver divergência entre eles, avise e pergunte.

### Regras
- Não redesenhe, não "melhore" e não simplifique o layout por conta própria.
- Não acrescente seções, botões, textos, gradientes, sombras ou animações que não estejam no design.
- Não remova elementos visíveis no design. Se algo não tiver função ainda, implemente o visual e marque com `TODO`.
- Use somente tokens. Nada de cor, fonte ou medida solta no componente. Se faltar um token, adicione-o no tema com o valor exato do `code.html`.
- Preserve fonte, peso, altura de linha, espaçamento entre letras, proporções de imagem, raios, opacidades, blur e ordem das camadas.
- Os textos do design são a referência de layout. Teste também com títulos longos e listas vazias.

### Adaptando o `code.html`
- Remova o Tailwind via CDN e a configuração inline. Passe os tokens para o tema do projeto.
- Se o projeto ainda não tiver solução de estilo, use Tailwind integrado ao Vite.
- Converta a marcação repetida em componentes.
- Troque `div` clicável por `button` ou `a`, e use HTML semântico sem mudar a aparência.
- Troque imagens provisórias por componentes que recebem a URL dos dados.
- Ícones: use SVG inline, só os necessários, do mesmo conjunto e estilo do design. Não carregue uma fonte de ícones inteira.

### Logos
Os logos (ícone, logo e logo de Natal) são SVG finais. Não altere paths, cores nem proporções. Animações atuam apenas em `transform`, `opacity` ou máscaras.

### Estados e telas não desenhados
Hover, foco, ativo, desabilitado, carregando, vazio, erro e larguras intermediárias: derive dos tokens existentes, com o mínimo de invenção, e **liste no relatório final** o que foi decidido sem referência.

---

## 2. Performance

### Metas
| Métrica | Meta |
|---|---|
| LCP | < 2,5 s |
| INP | < 200 ms |
| CLS | < 0,1 |
| JS inicial (gzip) | < 100 KB (ajustável, avise se passar) |

Meça em mobile com CPU e rede limitadas.

### Reatividade do Solid (vale para 1.x e 2.x)
- Solid não é React: o componente executa uma vez. Não existem re-render, `useState`, `useEffect` nem `useMemo`.
- **Nunca desestruture props.** Acesse `props.titulo`.
- Valores derivados simples são funções. Use `createMemo` só para cálculo caro ou compartilhado.
- Não use efeito para sincronizar estado que pode ser derivado.
- Use `<Show>`, `<Switch>` e `<For>` em vez de ternários complexos e `.map()`.
- Use store para estado aninhado. Mantenha o estado o mais local possível.
- Limpe timers, listeners, observers e instâncias do player com `onCleanup` ou o retorno do ciclo de vida.

### Específico por versão

| Necessidade | Solid 1.x | Solid 2.x |
|---|---|---|
| Ao montar | `onMount` | `onSettled` (retorna o cleanup) |
| Efeito | `createEffect(fn)` | `createEffect(compute, apply)` |
| Dados assíncronos | `createResource` | `createMemo` assíncrono |
| Carregamento | `<Suspense>` | `<Loading>` |
| Erros | `<ErrorBoundary>` | `<Errored>` |
| Lista por posição | `<Index>` | `<For keyed={false}>` |
| Import do DOM | `solid-js/web` | `@solidjs/web` |

### Carregamento e bundle
- Toda rota usa `lazy()`. O player e suas bibliotecas (ex.: `hls.js`) só carregam ao entrar no player.
- Antes de instalar uma dependência, informe o peso e verifique se a plataforma já resolve.
- Importe só o necessário. Evite arquivos barril que puxem tudo.
- Busque dados em paralelo, evitando cascatas de requisições.
- Cada bloco assíncrono tem seu próprio limite de carregamento, com skeleton nas mesmas dimensões do conteúdo.

### Imagens (o maior peso de um streaming)
- Sempre defina `width` e `height` ou `aspect-ratio`.
- Use AVIF ou WebP com `srcset` e `sizes`. Nunca baixe um pôster maior que o exibido.
- Imagem do destaque (LCP): carregamento imediato com `fetchpriority="high"`.
- Fora da primeira tela: `loading="lazy"` e `decoding="async"`.

### Listas e carrosséis
- Use `scroll-snap` nativo antes de qualquer biblioteca.
- Renderize fileiras conforme se aproximam da tela (`IntersectionObserver` ou `content-visibility: auto`).
- Virtualize catálogos longos.
- Não crie um observer ou listener por card.

### Fontes e CSS
- Fontes locais em WOFF2, com subset, só nos pesos usados e `font-display: swap`.
- Sem `@import` de fontes no CSS.

### Animações
- Anime apenas `transform` e `opacity`. Prefira CSS a JavaScript.
- Evite `filter` e `backdrop-filter` em áreas grandes que rolam. Se o design exigir, mantenha e avise o custo.
- Respeite `prefers-reduced-motion`.
- A animação de logo nunca pode atrasar o conteúdo.

### Player
- Carregue o vídeo só com intenção do usuário. Previews em hover: com atraso, um por vez, e desligados em telas de toque e no modo de economia de dados.
- Destrua a instância e aborte as requisições ao sair.

### PWA
- O service worker pré-armazena só o shell essencial.
- **Não** coloque segmentos de vídeo nem respostas autenticadas no cache.
- Atualizações do app não podem interromper uma reprodução.

---

## 3. TypeScript e organização
- `strict: true`. Sem `any` e sem `@ts-ignore` sem justificativa em comentário.
- Valide as respostas da API na borda.
- Componentes pequenos, separando interface de acesso a dados.
- Não refatore código fora do escopo pedido.
- Nenhum segredo ou chave no frontend.

---

## 4. Quando fidelidade e performance conflitarem
Mantenha a aparência e otimize a implementação (formato da imagem, CSS no lugar de JS, carregamento adiado). Se só der para ganhar performance mudando o visual, **não mude**: explique o custo, proponha a alternativa e espere a decisão.

---

## 5. Definição de pronto

Só declare a tarefa concluída depois de:

- [ ] `tsc --noEmit` sem erros
- [ ] `vite build` sem erros, com o tamanho dos chunks conferido
- [ ] Comparação visual com o `screen.png`, na mesma largura
- [ ] Teste em 360, 768, 1280 e 1920 px, sem rolagem horizontal
- [ ] Navegação por teclado com foco visível
- [ ] Console sem erros nem avisos de reatividade

Se não conseguir executar ou ver algo, diga isso. Nunca afirme que verificou o que não verificou.

Encerre com um relatório curto: o que mudou, desvios em relação ao design, decisões sem referência e impacto no bundle.
