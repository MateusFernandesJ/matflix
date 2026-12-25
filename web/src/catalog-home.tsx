import { For, Show, type JSX } from "solid-js";
import type { UnifiedTitle } from "./catalog";
import { CatalogNavbar, type CatalogNavId } from "./catalog-nav";
import { InfoIcon, PlayIcon } from "./icons";

export type CatalogRowSection = {
  key: string;
  title: string;
  items: UnifiedTitle[];
  /** "home" = rows from Início (36px title, 16px gap); "collection" = rows from Top 10 (22px title, 8px gap). */
  style: "home" | "collection";
  /** Top 10 numbered posters. */
  numbered?: boolean;
  indicatorCount: number;
  loading?: boolean;
  seeAll?: () => void;
  emptyMessage?: string;
  anchorId?: string;
};

type CatalogHomeProps = {
  hero: UnifiedTitle | null;
  loading: boolean;
  heroError: string;
  rows: CatalogRowSection[];
  profileOpen: boolean;
  profileMenu: () => JSX.Element;
  isOriginal: (item: UnifiedTitle) => boolean;
  isAddedToday: (item: UnifiedTitle) => boolean;
  onWatch: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenInfo: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenItem: (item: UnifiedTitle) => void;
  onNavigate: (id: CatalogNavId) => void;
  onOpenSearch: () => void;
  onToggleProfile: () => void;
};

const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6"];

function Hero(props: {
  hero: UnifiedTitle | null;
  loading: boolean;
  error: string;
  onWatch: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenInfo: (event: MouseEvent, item: UnifiedTitle) => void;
}) {
  return (
    <section class="ch-hero" aria-labelledby="ch-hero-title">
      <Show when={props.hero}>
        {(hero) => (
          <Show when={hero().backdropUrl || hero().posterUrl}>
            {(src) => (
              <img
                class="ch-hero__bg"
                src={src()}
                alt=""
                width="1280"
                height="720"
                fetchpriority="high"
                decoding="async"
              />
            )}
          </Show>
        )}
      </Show>
      <div class="ch-hero__scrim-v" />
      <div class="ch-hero__scrim-h" />

      <div class="ch-hero__content">
        <Show
          when={props.hero}
          fallback={
            <div class="ch-hero__info">
              <h1 id="ch-hero-title" class="ch-hero__title">
                {props.loading ? "Carregando catálogo" : "Catálogo MSFLIX"}
              </h1>
              <p class="ch-hero__overview">{props.error || "Seu catálogo pessoal de séries e filmes."}</p>
            </div>
          }
        >
          {(hero) => (
            <div class="ch-hero__info">
              <span class="ch-hero__eyebrow">{hero().mediaType === "tv" ? "Série" : "Filme"}</span>
              <h1 id="ch-hero-title" class="ch-hero__title">
                {hero().title}
              </h1>
              <p class="ch-hero__overview">{hero().overview || "Sinopse não disponível."}</p>
              <div class="ch-hero__actions">
                <button
                  type="button"
                  class="ch-btn ch-btn--primary nav-item focusable"
                  onClick={(event) => props.onWatch(event, hero())}
                >
                  <PlayIcon size={28} />
                  <span>ASSISTIR</span>
                </button>
                <button
                  type="button"
                  class="ch-btn ch-btn--secondary nav-item focusable"
                  onClick={(event) => props.onOpenInfo(event, hero())}
                >
                  <InfoIcon size={28} />
                  <span>MAIS INFORMAÇÕES</span>
                </button>
              </div>
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}

export function LandscapeCard(props: {
  item: UnifiedTitle;
  original: boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const src = () => props.item.backdropUrl || props.item.posterUrl;
  return (
    <button
      type="button"
      class="ch-card nav-item focusable"
      aria-label={`Abrir detalhes: ${props.item.title}`}
      onClick={() => props.onOpen(props.item)}
    >
      <Show when={src()} fallback={<span class="ch-card__fallback">{props.item.title}</span>}>
        {(url) => (
          <img class="ch-card__img" src={url()} alt="" width="342" height="192" loading="lazy" decoding="async" />
        )}
      </Show>
      <span class="ch-card__scrim" aria-hidden="true" />
      <Show when={props.original}>
        <span class="ch-card__badge" aria-hidden="true">
          MS
        </span>
      </Show>
    </button>
  );
}

function Top10Card(props: {
  item: UnifiedTitle;
  rank: number;
  addedToday: boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const src = () => props.item.posterUrl || props.item.backdropUrl;
  return (
    <button
      type="button"
      class="ch-top10-card nav-item focusable"
      aria-label={`${props.rank}. ${props.item.title}`}
      onClick={() => props.onOpen(props.item)}
    >
      <svg class="ch-top10-card__rank" viewBox="0 0 90 140" aria-hidden="true">
        <text x={props.rank === 1 ? 10 : 4} y="128" class="ch-top10-card__num">
          {props.rank}
        </text>
      </svg>
      <span class="ch-top10-card__poster">
        <Show when={src()} fallback={<span class="ch-card__fallback">{props.item.title}</span>}>
          {(url) => (
            <img class="ch-card__img" src={url()} alt="" width="300" height="450" loading="lazy" decoding="async" />
          )}
        </Show>
        <Show when={props.addedToday}>
          <span class="ch-top10-card__new">Adicionado hoje</span>
        </Show>
      </span>
    </button>
  );
}

function RowSection(props: {
  section: CatalogRowSection;
  isOriginal: (item: UnifiedTitle) => boolean;
  isAddedToday: (item: UnifiedTitle) => boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const hasContent = () =>
    props.section.items.length > 0 || Boolean(props.section.loading) || Boolean(props.section.emptyMessage);

  return (
    <Show when={hasContent()}>
      <section
        class="ch-row"
        classList={{ "ch-row--collection": props.section.style === "collection" }}
        id={props.section.anchorId}
        aria-labelledby={`ch-row-${props.section.key}`}
      >
        <div class="ch-row__head">
          <h2
            id={`ch-row-${props.section.key}`}
            class="ch-row__title"
            classList={{ "ch-row__title--lg": props.section.style === "home" }}
          >
            {props.section.title}
          </h2>

          <Show
            when={props.section.seeAll}
            fallback={
              <Show when={props.section.indicatorCount > 0}>
                <div class="ch-indicators" aria-hidden="true">
                  <For each={Array.from({ length: props.section.indicatorCount }, (_, i) => i)}>
                    {(i) => <span classList={{ "is-active": i === 0 }} />}
                  </For>
                </div>
              </Show>
            }
          >
            {(seeAll) => (
              <button type="button" class="ch-row__see-all nav-item focusable" onClick={() => seeAll()()}>
                VER TUDO
              </button>
            )}
          </Show>
        </div>

        <Show
          when={props.section.items.length > 0 || props.section.loading}
          fallback={<p class="ch-row__empty">{props.section.emptyMessage}</p>}
        >
          <div class="ch-grid" classList={{ "ch-grid--collection": props.section.style === "collection" }}>
            <Show
              when={props.section.items.length > 0}
              fallback={
                <For each={SKELETON_KEYS}>
                  {() => <div class="ch-skeleton" aria-hidden="true" />}
                </For>
              }
            >
              <For each={props.section.items}>
                {(item, index) =>
                  props.section.numbered ? (
                    <Top10Card
                      item={item}
                      rank={index() + 1}
                      addedToday={props.isAddedToday(item)}
                      onOpen={props.onOpen}
                    />
                  ) : (
                    <LandscapeCard item={item} original={props.isOriginal(item)} onOpen={props.onOpen} />
                  )
                }
              </For>
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}

export function CatalogHomePage(props: CatalogHomeProps) {
  return (
    <>
      <CatalogNavbar
        active={() => "home"}
        profileOpen={props.profileOpen}
        profileMenu={props.profileMenu}
        onNavigate={(id) => props.onNavigate(id)}
        onOpenSearch={() => props.onOpenSearch()}
        onToggleProfile={() => props.onToggleProfile()}
      />

      <Hero
        hero={props.hero}
        loading={props.loading}
        error={props.heroError}
        onWatch={(event, item) => props.onWatch(event, item)}
        onOpenInfo={(event, item) => props.onOpenInfo(event, item)}
      />

      <main class="ch-main">
        <For each={props.rows}>
          {(section) => (
            <RowSection
              section={section}
              isOriginal={props.isOriginal}
              isAddedToday={props.isAddedToday}
              onOpen={(item) => props.onOpenItem(item)}
            />
          )}
        </For>
      </main>
    </>
  );
}
