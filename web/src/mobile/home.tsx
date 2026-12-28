import { For, Show, createEffect, createSignal, on } from "solid-js";
import { fetchTextlessPoster, type UnifiedTitle } from "../catalog";
import type { CatalogRowSection } from "../catalog-home";
import type { CatalogNavId } from "../catalog-nav";
import { TitleLogo, sizedImage } from "../tv/parts";
import { DownloadBubble, TabBar, Top10 } from "./nav";

const CHIPS: [CatalogNavId, string][] = [["series", "Séries"], ["movies", "Filmes"], ["anime", "Animes"], ["news", "Novidades"], ["categories", "Categorias"]];

export default function MobileHome(props: {
  title: string;
  active: CatalogNavId | null;
  hero: UnifiedTitle | null;
  rank: string | null;
  rows: CatalogRowSection[];
  grid: UnifiedTitle[];
  sentinel: (el: HTMLDivElement) => void;
  token: string;
  loading: boolean;
  error: string;
  inList: boolean;
  isTop10: (item: UnifiedTitle) => boolean;
  onRetry: () => void;
  onPlay: (event: MouseEvent, item: UnifiedTitle) => void;
  onToggleList: (item: UnifiedTitle) => void;
  onOpenItem: (item: UnifiedTitle) => void;
  onNavigate: (id: CatalogNavId) => void;
  onSearch: () => void;
  onDownloads: () => void;
}) {
  // Pôster sem texto, para o logo não duplicar o nome impresso na arte.
  const [art, setArt] = createSignal<string | null>(null);
  createEffect(
    on(
      () => props.hero && `${props.hero.mediaType}:${props.hero.id}`,
      (key) => {
        const hero = props.hero;
        setArt(null);
        if (!hero) return;
        void fetchTextlessPoster(hero.mediaType, hero.id, props.token).then((url) => {
          if (props.hero && `${props.hero.mediaType}:${props.hero.id}` === key) {
            setArt(url || sizedImage(hero.backdropUrl, "w780") || hero.posterUrl);
          }
        });
      },
    ),
  );
  // Luz ambiente: a própria arte em miniatura, muito desfocada (leve e sem canvas/CORS).
  const glow = () => art()?.replace(/\/t\/p\/w\d+\//, "/t/p/w92/");

  const card = (item: UnifiedTitle) => (
    <button type="button" class="m-card" aria-label={item.title} onClick={() => props.onOpenItem(item)}>
      <Show when={item.posterUrl || item.backdropUrl} fallback={<span>{item.title}</span>}>
        <img src={(item.posterUrl || item.backdropUrl)!} alt="" loading="lazy" decoding="async" />
      </Show>
      <Show when={props.isTop10(item)}><Top10 /></Show>
    </button>
  );

  return (
    <main class="m-page">
      <Show when={glow()}>{(src) => <img class="m-glow" src={src()} alt="" aria-hidden="true" />}</Show>
      <header class="m-head">
        <img src="/favicon.svg" alt="MS" width="36" height="36" />
        <h1>{props.title}</h1>
        <DownloadBubble onOpen={() => props.onDownloads()} />
        <button type="button" class="m-icon" aria-label="Buscar" onClick={() => props.onSearch()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM15.5 15.5L21 21" /></svg>
        </button>
      </header>
      <nav class="m-chips" aria-label="Filtros">
        <For each={CHIPS}>
          {([id, label]) => (
            <button type="button" class="m-chip" aria-pressed={props.active === id} onClick={() => props.onNavigate(props.active === id ? "home" : id)}>
              {label}
            </button>
          )}
        </For>
      </nav>

      <Show when={props.hero} fallback={<div class="m-hero m-hero--empty" role="status">{props.loading ? "Carregando catálogo" : props.error || "Nenhum destaque no momento."}</div>}>
        {(hero) => (
          <section class="m-hero" aria-label={hero().title}>
            <button type="button" class="m-hero__art" aria-label={`Detalhes de ${hero().title}`} onClick={() => props.onOpenItem(hero())}>
              <Show when={art()}>{(src) => <img src={src()} alt="" fetchpriority="high" />}</Show>
            </button>
            <div class="m-hero__info">
              <TitleLogo item={hero()} token={props.token} class="m-logo" />
              <Show when={props.rank}>
                <p class="m-rank"><Top10 />{props.rank} hoje</p>
              </Show>
              <div class="m-actions">
                <button type="button" class="m-btn m-btn--play" onClick={(e) => props.onPlay(e, hero())}>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4l14 8-14 8z" fill="currentColor" /></svg>Assistir
                </button>
                <button type="button" class="m-btn" aria-pressed={props.inList} onClick={() => props.onToggleList(hero())}>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d={props.inList ? "M4 12l5 5L20 6" : "M12 4v16M4 12h16"} /></svg>Minha lista
                </button>
              </div>
            </div>
          </section>
        )}
      </Show>
      <Show when={props.error}>
        <button type="button" class="m-chip m-retry" onClick={() => props.onRetry()}>Tentar novamente</button>
      </Show>

      <For each={props.rows.filter((row) => row.items.length)}>
        {(row) => (
          <section class="m-row">
            <h2>{row.title}</h2>
            <div class="m-rail"><For each={row.items}>{card}</For></div>
          </section>
        )}
      </For>
      <Show when={props.grid.length}>
        <section class="m-row">
          <h2>Explorar catálogo</h2>
          <div class="m-grid"><For each={props.grid}>{card}</For></div>
        </section>
      </Show>
      <div ref={(el) => props.sentinel(el)} style={{ height: "1px" }} />
      <TabBar active="home" onHome={() => props.onNavigate("home")} onSearch={() => props.onSearch()} onMine={() => props.onNavigate("mylist")} />
    </main>
  );
}
