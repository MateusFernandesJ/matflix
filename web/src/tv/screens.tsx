import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import type { ApiKeys, UnifiedTitle } from "../catalog";
import { PlayIcon, SearchIcon, SettingsIcon } from "../icons";
import { RatingPill, TitleLogo, createTitleMeta, sizedImage, titleKey } from "./parts";
import { focusElement } from "./remote";

export type TvNavId = "home" | "series" | "movies" | "anime" | "mylist";
export type TvRow = { key: string; title: string; items: UnifiedTitle[] };

const NAV: Array<{ id: TvNavId; label: string }> = [
  { id: "home", label: "Início" },
  { id: "series", label: "Séries" },
  { id: "movies", label: "Filmes" },
  { id: "anime", label: "Animes" },
  { id: "mylist", label: "Minha MSFLIX" },
];

const HERO_ROTATION_MS = 12_000;
const brandLogo = () => "/logo.svg";

export function TvNavbar(props: {
  active: TvNavId | "search" | null;
  initial: string;
  onNavigate: (id: TvNavId) => void;
  onSearch: () => void;
  onSettings: () => void;
}) {
  return (
    <header class="tvn" data-tv-row>
      <div class="tvn__left">
        <button type="button" class="tvn__avatar" aria-label="Perfil" onClick={() => props.onSettings()}>
          {props.initial}
        </button>
        <button type="button" class="tvn__icon" aria-label="Configurações" onClick={() => props.onSettings()}>
          <SettingsIcon size={28} />
        </button>
      </div>
      <nav class="tvn__center" aria-label="Navegação TV">
        <button
          type="button"
          class="tvn__icon"
          aria-label="Buscar"
          aria-current={props.active === "search" ? "page" : undefined}
          onClick={() => props.onSearch()}
        >
          <SearchIcon size={30} />
        </button>
        <For each={NAV}>
          {(entry) => (
            <button
              type="button"
              class="tvn__link"
              aria-current={props.active === entry.id ? "page" : undefined}
              onClick={() => props.onNavigate(entry.id)}
            >
              {entry.label}
            </button>
          )}
        </For>
      </nav>
      <img class="tvn__brand" src={brandLogo()} alt="MSFLIX" width="500" height="199" />
    </header>
  );
}

export function TvCard(props: {
  item: UnifiedTitle;
  token: string;
  original?: boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const image = () => props.item.backdropUrl || props.item.posterUrl;
  return (
    <button type="button" class="tv-card" aria-label={props.item.title} onClick={() => props.onOpen(props.item)}>
      <Show when={image()}>{(src) => <img class="tv-fill" src={src()} alt="" loading="lazy" decoding="async" />}</Show>
      <span class="tv-card__shade" aria-hidden="true" />
      <Show when={props.original}>
        <img class="tv-card__ms" src="/icon.svg" alt="" />
      </Show>
      <TitleLogo item={props.item} token={props.token} class="tv-card__logo" />
    </button>
  );
}

function Hero(props: {
  items: UnifiedTitle[];
  token: string;
  keys: ApiKeys;
  isOriginal: (item: UnifiedTitle) => boolean;
  rankLabel: (item: UnifiedTitle) => string | null;
  onWatch: (item: UnifiedTitle) => void;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const [index, setIndex] = createSignal(0);
  const item = () => props.items[index() % Math.max(1, props.items.length)];
  const meta = createTitleMeta(item, () => props.keys);

  onMount(() => {
    let lastInput = 0;
    const touch = () => (lastInput = Date.now());
    window.addEventListener("keydown", touch, true);
    const timer = window.setInterval(() => {
      if (document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      if (Date.now() - lastInput >= HERO_ROTATION_MS && window.scrollY < 40) setIndex((i) => (i + 1) % Math.max(1, props.items.length));
    }, HERO_ROTATION_MS);
    onCleanup(() => {
      window.removeEventListener("keydown", touch, true);
      window.clearInterval(timer);
    });
  });

  return (
    <div class="tv-hero">
      <Show when={item()} fallback={<p class="tv-loading" role="status">Carregando catálogo…</p>}>
        {/* keyed: cada troca de destaque reinicia a transição da imagem. */}
        <Show when={sizedImage(item()!.backdropUrl || item()!.posterUrl, "w1280")} keyed>
          {(src) => <img class="tv-hero__art" src={src} alt="" fetchpriority="high" />}
        </Show>
        <Show when={props.isOriginal(item()!)}>
          <img class="tv-hero__ms" src="/icon.svg" alt="" />
        </Show>
        <div class="tv-hero__info">
          <TitleLogo item={item()!} token={props.token} class="tv-hero__logo" />
          <div class="tv-meta">
            <For each={meta().parts}>{(part) => <span>{part}</span>}</For>
            <Show when={meta().rating}>
              <RatingPill cert={meta().rating} />
            </Show>
          </div>
          <p class="tv-synopsis">{meta().overview}</p>
        </div>
      </Show>
      {/* Os botões ficam montados durante a troca do destaque para não perder o foco. */}
      <Show when={props.items.length > 0}>
        <div class="tv-actions" data-tv-row>
          <button type="button" class="tv-btn tv-btn--primary" data-tv-autofocus onClick={() => props.onWatch(item()!)}>
            <PlayIcon size={30} />
            <span>Assistir</span>
          </button>
          <button type="button" class="tv-btn" onClick={() => props.onOpen(item()!)}>
            Mais informações
          </button>
        </div>
        <Show when={props.rankLabel(item()!)}>
          {(label) => (
            <div class="tv-rank">
              <span class="tv-rank__badge">
                <small>TOP</small>10
              </span>
              {label()}
            </div>
          )}
        </Show>
      </Show>
    </div>
  );
}

/** Desliza o conteúdo novo a partir do lado para onde o controle foi. Só transform e opacity. */
function slide(root: HTMLElement | undefined, direction: number): void {
  if (!root || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  for (const el of root.querySelectorAll<HTMLElement>(".tv-fill, .tv-logo")) {
    el.animate?.(
      [
        { opacity: 0.25, transform: `translateX(${Math.sign(direction) * 6}%)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 240, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
    );
  }
}

function Spotlight(props: { items: UnifiedTitle[]; token: string; keys: ApiKeys; onOpen: (item: UnifiedTitle) => void }) {
  const [index, setIndex] = createSignal(0);
  const total = () => props.items.length;
  const at = (offset: number) => props.items[(index() + offset) % total()];
  const current = () => (total() ? at(0) : undefined);
  const meta = createTitleMeta(current, () => props.keys);
  let grid: HTMLDivElement | undefined;
  const step = (delta: number) => {
    if (!total()) return;
    setIndex((i) => (i + delta + total()) % total());
    slide(grid, delta);
  };
  let button: HTMLButtonElement | undefined;

  createEffect(on(total, () => setIndex(0), { defer: true }));

  return (
    <Show when={current()}>
      <Show when={current()!.backdropUrl}>
        {(src) => <img class="tv-ambient" src={src()} alt="" />}
      </Show>
      <div class="tv-spot" ref={grid}>
        <div class="tv-spot__main" data-tv-row>
          <button
            type="button"
            class="tv-spot__card"
            data-tv-spot
            ref={(el) => {
              button = el;
              el.addEventListener("tv-step", (event) => step((event as CustomEvent<number>).detail));
            }}
            aria-label={`${current()!.title}. Esquerda e direita trocam o título.`}
            onClick={() => props.onOpen(current()!)}
          >
            <Show when={sizedImage(current()!.backdropUrl || current()!.posterUrl, "w1280")}>
              {(src) => <img class="tv-fill" src={src()} alt="" />}
            </Show>
            <span class="tv-card__shade" aria-hidden="true" />
            <TitleLogo item={current()!} token={props.token} class="tv-spot__logo" />
          </button>
        </div>
        <For each={[1, 2, 3]}>
          {(offset) => (
            <button
              type="button"
              class="tv-spot__poster"
              tabindex="-1"
              aria-label={at(offset).title}
              onClick={() => {
                step(offset);
                focusElement(button);
              }}
            >
              <img class="tv-fill" src={at(offset).backdropUrl || at(offset).posterUrl || ""} alt="" loading="lazy" />
              <span class="tv-card__shade" aria-hidden="true" />
              <TitleLogo item={at(offset)} token={props.token} class="tv-card__logo" />
            </button>
          )}
        </For>
      </div>
      <div class="tv-spot__details">
        <div class="tv-meta tv-meta--muted">
          <For each={meta().parts}>{(part) => <span>{part}</span>}</For>
          <Show when={meta().rating}>
            <RatingPill cert={meta().rating} />
          </Show>
        </div>
        <p class="tv-synopsis">{meta().overview}</p>
      </div>
    </Show>
  );
}

function Row(props: {
  title: string;
  items: UnifiedTitle[];
  token: string;
  hint?: string;
  isOriginal: (item: UnifiedTitle) => boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  return (
    <>
      <div class="tv-head">
        <h2 class="tv-head__title">{props.title}</h2>
        <Show when={props.hint}>
          <span class="tv-head__hint">{props.hint}</span>
        </Show>
      </div>
      <div class="tv-row" data-tv-row data-tv-scroll>
        <For each={props.items}>
          {(item) => <TvCard item={item} token={props.token} original={props.isOriginal(item)} onOpen={props.onOpen} />}
        </For>
      </div>
    </>
  );
}

export function TvBrowse(props: {
  heroItems: UnifiedTitle[];
  originals: TvRow;
  picks: UnifiedTitle[];
  rows: TvRow[];
  token: string;
  keys: ApiKeys;
  isOriginal: (item: UnifiedTitle) => boolean;
  rankLabel: (item: UnifiedTitle) => string | null;
  onWatch: (item: UnifiedTitle) => void;
  onOpen: (item: UnifiedTitle) => void;
}) {
  onMount(() => window.scrollTo(0, 0));
  const hero = createMemo(() => props.heroItems.slice(0, 5));

  return (
    <main class="tv-main">
      <section class="tv-first" data-tv-section aria-label="Destaque">
        <Hero
          items={hero()}
          token={props.token}
          keys={props.keys}
          isOriginal={props.isOriginal}
          rankLabel={props.rankLabel}
          onWatch={props.onWatch}
          onOpen={props.onOpen}
        />
        <Show when={props.originals.items.length > 0}>
          <Row
            title={props.originals.title}
            items={props.originals.items}
            token={props.token}
            hint="↓ Sua próxima escolha"
            isOriginal={props.isOriginal}
            onOpen={props.onOpen}
          />
        </Show>
      </section>

      <Show when={props.picks.length > 0}>
        <section class="tv-screen" data-tv-section aria-label="Sua próxima escolha">
          <div class="tv-head">
            <h2 class="tv-head__title">Sua próxima escolha</h2>
            <span class="tv-head__hint">↑ Voltar ao destaque</span>
          </div>
          <Spotlight items={props.picks} token={props.token} keys={props.keys} onOpen={props.onOpen} />
        </section>
      </Show>

      <For each={props.rows.map((row) => row.key)}>
        {(key) => {
          const row = () => props.rows.find((entry) => entry.key === key)!;
          return (
            <section class="tv-shelf" data-tv-section aria-label={row()?.title}>
              <Show when={row()}>
                <Row
                  title={row().title}
                  items={row().items}
                  token={props.token}
                  hint="Pressione ↓ para avançar"
                  isOriginal={props.isOriginal}
                  onOpen={props.onOpen}
                />
              </Show>
            </section>
          );
        }}
      </For>
    </main>
  );
}

export function TvMyMsflix(props: {
  rows: TvRow[];
  token: string;
  isOriginal: (item: UnifiedTitle) => boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  onMount(() => window.scrollTo(0, 0));
  const filled = () => props.rows.filter((row) => row.items.length > 0);
  return (
    <main class="tv-main">
      <Show
        when={filled().length > 0}
        fallback={<p class="tv-loading">Sua lista está vazia. Abra um título e escolha "Minha lista".</p>}
      >
        <For each={filled()}>
          {(row) => (
            <section class="tv-shelf" data-tv-section aria-label={row.title}>
              <Row title={row.title} items={row.items} token={props.token} isOriginal={props.isOriginal} onOpen={props.onOpen} />
            </section>
          )}
        </For>
      </Show>
    </main>
  );
}

export { titleKey };
