import { For, Show, createMemo } from "solid-js";
import type { UnifiedTitle, WatchEntry } from "./catalog";
import { GENRE_CATEGORIES, type GenreCategory } from "./categories";
import { LandscapeCard } from "./catalog-home";
import { contentKindFromMedia } from "./content";
import { ArrowForwardIcon, CloseIcon, ExploreIcon, TrendingUpIcon } from "./icons";
import { buildDetailPath, buildSearchPath } from "./routing";

const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6"];

/* ========================
   Minha lista
   ======================== */
export function MyListPage(props: {
  items: UnifiedTitle[];
  tmdbToken: string;
  loading: boolean;
  isOriginal: (item: UnifiedTitle) => boolean;
  onOpenItem: (item: UnifiedTitle) => void;
  onExplore: () => void;
  onTop10: () => void;
}) {
  return (
    <main class="sp-main sp-main--list" aria-labelledby="mylist-title" aria-busy={props.loading}>
      <header class="sp-head">
        <h1 id="mylist-title" class="sp-title">
          Minha lista
        </h1>
      </header>

      <Show
        when={props.items.length > 0 || !props.loading}
        fallback={
          <div class="sp-grid" role="status" aria-label="Carregando sua lista">
            <For each={SKELETON_KEYS}>{() => <div class="ch-skeleton" aria-hidden="true" />}</For>
          </div>
        }
      >
        <Show
          when={props.items.length > 0}
          fallback={
            <section class="sp-empty" aria-label="Minha lista vazia">
              <div class="sp-empty__copy">
                <h2 class="sp-empty__title">SUA LISTA ESTÁ VAZIA</h2>
                <p class="sp-empty__subtitle">Você ainda não adicionou nenhum título à sua lista.</p>
              </div>
              <div class="sp-empty__actions">
                <a
                  href="/"
                  class="sp-btn sp-btn--primary nav-item focusable"
                  onClick={(event) => {
                    event.preventDefault();
                    props.onExplore();
                  }}
                >
                  <ExploreIcon size={22} />
                  <span>EXPLORAR CATÁLOGO</span>
                </a>
                <a
                  href="/#ch-top-movies"
                  class="sp-btn sp-btn--secondary nav-item focusable"
                  onClick={(event) => {
                    event.preventDefault();
                    props.onTop10();
                  }}
                >
                  <TrendingUpIcon size={22} />
                  <span>VER TOP 10 HOJE</span>
                </a>
              </div>
            </section>
          }
        >
          <div class="sp-grid">
            <For each={props.items}>
              {(item) => <LandscapeCard item={item} tmdbToken={props.tmdbToken} original={props.isOriginal(item)} onOpen={props.onOpenItem} />}
            </For>
          </div>
        </Show>
      </Show>
    </main>
  );
}

/* ========================
   Categorias
   ======================== */
export function CategoriesPage(props: {
  items: UnifiedTitle[];
  onSelectCategory: (category: GenreCategory) => void;
}) {
  const categoryImages = createMemo(() => {
    const images = new Map<string, string>();
    const withImage = props.items.filter((item) => Boolean(item.backdropUrl || item.posterUrl));
    const fallback = withImage.find((item) => item.backdropUrl) || withImage[0];
    for (const category of GENRE_CATEGORIES) {
      const match = withImage.find((item) =>
        (item.genres || []).some((genre) => category.imageGenres.includes(genre)),
      );
      const picked = match || fallback;
      images.set(category.slug, picked ? picked.backdropUrl || picked.posterUrl || "" : "");
    }
    return images;
  });

  return (
    <main class="sp-main" aria-labelledby="categories-title">
      <header class="sp-head">
        <h1 id="categories-title" class="sp-title">
          Categorias
        </h1>
        <p class="sp-subtitle">Navegue por gêneros, coleções e curadorias do catálogo MSFLIX.</p>
      </header>

      <section class="sp-cat-grid" aria-label="Gêneros principais">
        <For each={GENRE_CATEGORIES}>
          {(category) => (
            <a
              href={buildSearchPath("", "all", category.slug)}
              class="sp-cat nav-item focusable"
              onClick={(event) => {
                event.preventDefault();
                props.onSelectCategory(category);
              }}
            >
              <Show when={categoryImages().get(category.slug)}>
                {(src) => (
                  <img class="sp-cat__img" src={src()} alt="" width="640" height="400" loading="lazy" decoding="async" />
                )}
              </Show>
              <span class="sp-cat__scrim" aria-hidden="true" />
              <span class="sp-cat__body">
                <span class="sp-cat__label">{category.label}</span>
                <ArrowForwardIcon size={24} class="sp-cat__arrow" />
              </span>
            </a>
          )}
        </For>
      </section>
    </main>
  );
}

/* ========================
   Histórico de reprodução
   ======================== */
export function historyEntryTitle(entry: WatchEntry): string {
  const unit =
    entry.season != null && entry.episode != null && entry.mediaType === "tv"
      ? `T${entry.season}:E${entry.episode}`
      : "";
  if (entry.episodeLabel && entry.episodeLabel !== unit) {
    return `${entry.title} · ${entry.episodeLabel}`;
  }
  return unit ? `${entry.title} · ${unit}` : entry.title;
}

export function historyDateLabel(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "Assistido recentemente";
  const current = new Date(now);
  const then = new Date(timestamp);
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const startOfThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const days = Math.max(0, Math.round((startOfToday - startOfThen) / 86_400_000));
  if (days === 0) return "Assistido hoje";
  if (days === 1) return "Assistido ontem";
  if (days < 7) return `Assistido há ${days} dias`;
  if (days < 14) return "Assistido na semana passada";
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return `Assistido há ${weeks} semanas`;
  }
  return `Assistido em ${then.toLocaleDateString("pt-BR")}`;
}

function historyProgress(entry: WatchEntry): number {
  const stored = typeof entry.progress === "number" && Number.isFinite(entry.progress) ? entry.progress : 0;
  if (stored > 0) return Math.max(0, Math.min(1, stored));
  if (entry.durationSeconds && entry.durationSeconds > 0) {
    return Math.max(0, Math.min(1, (entry.positionSeconds ?? 0) / entry.durationSeconds));
  }
  return 0;
}

function historyHref(entry: WatchEntry): string {
  const kind = contentKindFromMedia(entry.mediaType, Boolean(entry.isAnime));
  return buildDetailPath(kind, entry.id, entry.title);
}

export function HistoryPage(props: {
  entries: WatchEntry[];
  onOpen: (entry: WatchEntry) => void;
  onRemove: (entry: WatchEntry) => void;
  onClear: () => void;
}) {
  return (
    <main class="sp-main" aria-labelledby="history-title">
      <header class="sp-headrow">
        <div class="sp-head">
          <h1 id="history-title" class="sp-title">
            Histórico de reprodução
          </h1>
          <p class="sp-subtitle">Retome de onde parou ou remova itens do seu histórico recente.</p>
        </div>
        <button
          type="button"
          class="sp-clear nav-item focusable"
          disabled={props.entries.length === 0}
          onClick={() => props.onClear()}
        >
          LIMPAR HISTÓRICO
        </button>
      </header>

      <Show
        when={props.entries.length > 0}
        fallback={<p class="sp-hist-empty" role="status">Seu histórico de reprodução está vazio.</p>}
      >
        <section class="sp-hist" aria-label="Episódios assistidos recentemente">
          <For each={props.entries}>
            {(entry) => (
              <article class="sp-hist-row">
                <a
                  class="sp-hist-link nav-item focusable"
                  href={historyHref(entry)}
                  onClick={(event) => {
                    event.preventDefault();
                    props.onOpen(entry);
                  }}
                >
                  <span class="sp-hist-thumb">
                    <Show
                      when={entry.backdropUrl || entry.posterUrl}
                      fallback={<span class="sp-hist-thumb__fallback" aria-hidden="true" />}
                    >
                      {(src) => <img src={src()} alt="" width="320" height="180" loading="lazy" decoding="async" />}
                    </Show>
                    <span
                      class="sp-hist-bar"
                      role="progressbar"
                      aria-label={`Progresso de ${historyEntryTitle(entry)}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(historyProgress(entry) * 100)}
                    >
                      <span class="sp-hist-bar__fill" style={{ width: `${Math.round(historyProgress(entry) * 100)}%` }} />
                    </span>
                  </span>
                  <span class="sp-hist-text">
                    <span class="sp-hist-title">{historyEntryTitle(entry)}</span>
                    <span class="sp-hist-date">{historyDateLabel(entry.at)}</span>
                  </span>
                </a>
                <button
                  type="button"
                  class="sp-hist-remove nav-item focusable"
                  aria-label={`Remover ${historyEntryTitle(entry)} do histórico`}
                  onClick={() => props.onRemove(entry)}
                >
                  <CloseIcon size={18} />
                </button>
              </article>
            )}
          </For>
        </section>
      </Show>
    </main>
  );
}
