import { For, Show, onMount, type JSX } from "solid-js";
import type { SearchFilter, UnifiedTitle } from "./catalog";
import { SEARCH_SHORTCUTS } from "./categories";
import { BackspaceIcon, CloseIcon, SearchIcon, SpaceBarIcon } from "./icons";
import { tvMode } from "./tv/mode";

const KEYS = "abcdefghijklmnopqrstuvwxyz1234567890".split("");
const SKELETONS = [1, 2, 3, 4, 5, 6, 7, 8];
const FILTER_LABELS: Record<SearchFilter, string> = { all: "Todos", tv: "Séries", movie: "Filmes", anime: "Animes" };

function ResultCard(props: { item: UnifiedTitle; top10: boolean; onOpen: (item: UnifiedTitle) => void; renderTitle?: (item: UnifiedTitle) => JSX.Element }) {
  // O backdrop não traz texto, então o título é desenhado por cima. O pôster já vem com o título.
  const image = () => props.item.backdropUrl || props.item.posterUrl;
  const showTitle = () => Boolean(props.item.backdropUrl) || !props.item.posterUrl;

  return (
    <button
      type="button"
      class="srch-card nav-item focusable"
      aria-label={`${props.item.title}${props.top10 ? ", Top 10" : ""}`}
      onClick={() => props.onOpen(props.item)}
    >
      <Show when={image()}>
        {(src) => <img class="srch-card__img" src={src()} alt="" loading="lazy" decoding="async" />}
      </Show>
      <span class="srch-card__shade" aria-hidden="true" />
      <Show when={props.top10}>
        <span class="srch-card__badge" aria-hidden="true">
          <small>TOP</small>
          <strong>10</strong>
        </span>
      </Show>
      <Show when={showTitle()}>
        <span class="srch-card__title" aria-hidden="true">
          {props.renderTitle?.(props.item) ?? <span>{props.item.title}</span>}
        </span>
      </Show>
    </button>
  );
}

export function SearchPage(props: {
  query: string;
  filter: SearchFilter;
  genre: string;
  heading: string;
  results: UnifiedTitle[];
  loading: boolean;
  error: string;
  isTop10: (item: UnifiedTitle) => boolean;
  onQueryChange: (value: string) => void;
  onSubmit: () => void;
  onSelectShortcut: (slug: string) => void;
  onClearFilter: () => void;
  onClear: () => void;
  onRetry: () => void;
  onOpenItem: (item: UnifiedTitle) => void;
  /** Substitui o nome em texto dos cards (a versão TV usa o logo). */
  renderTitle?: (item: UnifiedTitle) => JSX.Element;
}) {
  let inputEl!: HTMLInputElement;

  onMount(() => {
    // Só foca com mouse/teclado físico: no celular isso abriria o teclado nativo sobre os resultados.
    // Na TV o foco começa no teclado da tela, para não abrir o teclado do sistema.
    if (tvMode()) document.querySelectorAll<HTMLElement>(".srch-key")[2]?.focus({ preventScroll: true });
    else if (window.matchMedia?.("(pointer: fine)").matches) inputEl.focus({ preventScroll: true });
  });

  // Com a busca vazia, espaço e apagar não devem descartar a categoria selecionada.
  const press = (key: string) => {
    if (props.query || key !== " ") props.onQueryChange(props.query + key);
  };
  const erase = () => {
    if (props.query) props.onQueryChange(props.query.slice(0, -1));
  };
  const activeShortcut = () => (props.genre ? props.genre : props.query.trim() ? null : "");

  return (
    <main class="srch" aria-labelledby="srch-title">
      <aside class="srch__aside" aria-label="Teclado e categorias">
        <form
          class="srch-box"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            props.onSubmit();
          }}
        >
          <SearchIcon size={30} class="srch-box__icon" />
          <input
            ref={inputEl}
            type="search"
            class="srch-box__input nav-item"
            value={props.query}
            aria-label="Buscar no catálogo"
            placeholder="Digite para buscar..."
            autocomplete="off"
            enterkeyhint="search"
            onInput={(event) => props.onQueryChange(event.currentTarget.value)}
          />
          <Show when={props.query || props.genre}>
            <button type="button" class="srch-box__clear nav-item focusable" onClick={() => props.onClear()}>
              Limpar
            </button>
          </Show>
        </form>

        <div class="srch-keys" role="group" aria-label="Teclado virtual">
          <button type="button" class="srch-key srch-key--wide nav-item focusable" aria-label="Espaço" onClick={() => press(" ")}>
            <SpaceBarIcon size={30} />
          </button>
          <button type="button" class="srch-key srch-key--wide nav-item focusable" aria-label="Apagar" onClick={erase}>
            <BackspaceIcon size={30} />
          </button>
          <For each={KEYS}>
            {(key) => (
              <button type="button" class="srch-key nav-item focusable" onClick={() => press(key)}>
                {key}
              </button>
            )}
          </For>
        </div>

        <nav class="srch-cats" aria-label="Categorias sugeridas">
          <For each={SEARCH_SHORTCUTS}>
            {(shortcut) => (
              <button
                type="button"
                class="srch-cat nav-item focusable"
                aria-pressed={activeShortcut() === shortcut.slug}
                onClick={() => props.onSelectShortcut(shortcut.slug)}
              >
                {shortcut.label}
              </button>
            )}
          </For>
        </nav>
      </aside>

      <section class="srch__results" aria-busy={props.loading}>
        <div class="srch__head">
          <h1 id="srch-title" class="srch__title">
            {props.heading}
          </h1>
          <Show when={props.filter !== "all"}>
            <button type="button" class="srch__filter nav-item focusable" onClick={() => props.onClearFilter()}>
              <span>{FILTER_LABELS[props.filter]}</span>
              <CloseIcon size={14} />
              <span class="srch-sr">Remover filtro</span>
            </button>
          </Show>
        </div>

        <p class="srch-sr" role="status">
          {props.loading ? "Buscando" : `${props.results.length} títulos`}
        </p>

        <Show when={props.error}>
          <div class="inline-banner" role="alert">
            <p>{props.error}</p>
            <button type="button" class="btn btn--secondary btn--sm nav-item focusable" onClick={() => props.onRetry()}>
              Tentar novamente
            </button>
          </div>
        </Show>

        <Show
          when={props.results.length > 0}
          fallback={
            <Show
              when={props.loading}
              fallback={
                <Show when={!props.error}>
                  <div class="empty-box">
                    <p>
                      {props.query.trim()
                        ? `Nenhum resultado encontrado para "${props.query.trim()}".`
                        : "Nenhum título disponível no momento."}
                    </p>
                    <button type="button" class="btn btn--red nav-item focusable" onClick={() => props.onClear()}>
                      Limpar busca
                    </button>
                  </div>
                </Show>
              }
            >
              <div class="srch-grid" aria-hidden="true">
                <For each={SKELETONS}>{() => <div class="srch-card skeleton" />}</For>
              </div>
            </Show>
          }
        >
          <div class="srch-grid" classList={{ "is-stale": props.loading }}>
            <For each={props.results}>
              {(item) => <ResultCard item={item} top10={props.isTop10(item)} onOpen={props.onOpenItem} renderTitle={props.renderTitle} />}
            </For>
          </div>
        </Show>
      </section>
    </main>
  );
}
