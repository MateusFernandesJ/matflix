import { For, Show, createMemo } from "solid-js";
import type { UnifiedTitle } from "../catalog";
import { GENRE_CATEGORIES, categoryImageMap, type GenreCategory } from "../categories";
import { DownloadBubble, TabBar } from "./nav";

const Icon = (props: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={props.d} /></svg>;

export default function MobileCategories(props: {
  items: UnifiedTitle[];
  onSelectCategory: (category: GenreCategory) => void;
  onBack: () => void;
  onHome: () => void;
  onSearch: () => void;
  onMine: () => void;
  onDownloads: () => void;
}) {
  const images = createMemo(() => categoryImageMap(props.items));
  const art = (category: GenreCategory) => images().get(category.slug) || "";

  return (
    <main class="m-page m-categories">
      <header class="m-head">
        <button type="button" class="m-icon" aria-label="Voltar" onClick={() => props.onBack()}>
          <Icon d="M15 5l-7 7 7 7" />
        </button>
        <h1>Categorias</h1>
        <DownloadBubble onOpen={() => props.onDownloads()} />
        <button type="button" class="m-icon" aria-label="Buscar" onClick={() => props.onSearch()}>
          <Icon d="M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM15.5 15.5L21 21" />
        </button>
      </header>

      <p class="m-categories__sub">Navegue por gêneros, coleções e curadorias do catálogo MSFLIX.</p>

      <section class="m-categories__grid" aria-label="Gêneros principais">
        <For each={GENRE_CATEGORIES}>
          {(category) => (
            <button type="button" class="m-cat" onClick={() => props.onSelectCategory(category)}>
              <Show when={art(category)}>
                {(src) => <img class="m-cat__img" src={src()} alt="" loading="lazy" decoding="async" />}
              </Show>
              <span class="m-cat__scrim" aria-hidden="true" />
              <span class="m-cat__body">
                <span class="m-cat__label">{category.label}</span>
                <Icon d="M5 12h14M13 6l6 6-6 6" />
              </span>
            </button>
          )}
        </For>
      </section>

      <TabBar
        active={null}
        onHome={() => props.onHome()}
        onSearch={() => props.onSearch()}
        onMine={() => props.onMine()}
      />
    </main>
  );
}
