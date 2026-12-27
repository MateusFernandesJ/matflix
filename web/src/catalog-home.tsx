import { For, Show, createEffect, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import EmblaCarousel, { type EmblaCarouselType } from "embla-carousel";
import { fetchTitledBackdrop, type UnifiedTitle } from "./catalog";
import { CatalogNavbar, type CatalogNavId } from "./catalog-nav";
import { HeroSlider } from "./hero-slider";
import { NetflixCard, ViewportCard } from "./cards";
import { ChevronLeftIcon, ChevronRightIcon, InfoIcon, PlayIcon } from "./icons";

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
  activeNav?: () => CatalogNavId | null;
  hero: UnifiedTitle | null;
  heroSlides: UnifiedTitle[];
  tmdbToken: string;
  loading: boolean;
  heroError: string;
  hasTmdb: boolean;
  onRetry: () => void;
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
  infiniteItems: UnifiedTitle[];
  infiniteLoading: boolean;
  infiniteHasMore: boolean;
  infiniteSentinelRef: (el: HTMLDivElement) => void;
  infiniteTitle: string;
  showInfinite?: boolean;
};

const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6"];

const heroImageUrl = (url: string | null) =>
  url?.replace(/\/t\/p\/w(?:342|500|780)\//, "/t/p/w1280/") || null;

const titledBackdropWatchers = new Map<Element, () => void>();
let titledBackdropObserver: IntersectionObserver | null = null;

function observeTitledBackdrop(el: Element, callback: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    callback();
    return () => undefined;
  }
  if (!titledBackdropObserver) {
    titledBackdropObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const work = titledBackdropWatchers.get(entry.target);
          if (!work) continue;
          titledBackdropWatchers.delete(entry.target);
          titledBackdropObserver?.unobserve(entry.target);
          work();
        }
      },
      { rootMargin: "250px" },
    );
  }
  titledBackdropWatchers.set(el, callback);
  titledBackdropObserver.observe(el);
  return () => {
    if (titledBackdropWatchers.delete(el)) titledBackdropObserver?.unobserve(el);
  };
}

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
          <Show when={heroImageUrl(hero().backdropUrl || hero().posterUrl)}>
            {(src) => (
              <img
                class="ch-hero__bg"
                src={src()!}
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
  tmdbToken: string;
  original: boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const [cardImage, setCardImage] = createSignal<string | null>(null);
  let cardEl!: HTMLButtonElement;

  onMount(() => {
    const fallback = props.item.backdropUrl || props.item.posterUrl;
    const token = props.tmdbToken;
    if (!token?.trim()) {
      setCardImage(fallback);
      return;
    }
    const stop = observeTitledBackdrop(cardEl, () => {
      fetchTitledBackdrop({ id: props.item.id, mediaType: props.item.mediaType }, token)
        .then((url) => setCardImage(url || fallback))
        .catch(() => setCardImage(fallback));
    });
    onCleanup(stop);
  });

  const src = () => cardImage();
  return (
    <button
      ref={cardEl}
      type="button"
      class="ch-card nav-item focusable"
      classList={{ "ch-card--anime": props.item.isAnime }}
      aria-label={`Abrir detalhes: ${props.item.title}`}
      onClick={() => props.onOpen(props.item)}
    >
      <Show when={src()} fallback={<span class="ch-card__fallback">{props.item.title}</span>}>
        {(url) => (
          <img class="ch-card__img" src={url()} alt="" width="342" height="192" loading="lazy" decoding="async" />
        )}
      </Show>
      <span class="ch-card__scrim" aria-hidden="true" />
      <Show when={props.item.isAnime}>
        <span class="ch-card__anime-title">{props.item.title}</span>
      </Show>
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
  tmdbToken: string;
  isOriginal: (item: UnifiedTitle) => boolean;
  isAddedToday: (item: UnifiedTitle) => boolean;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const hasContent = () =>
    props.section.items.length > 0 || Boolean(props.section.loading) || Boolean(props.section.emptyMessage);

  const reduceMotion = () =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const [viewportEl, setViewportEl] = createSignal<HTMLDivElement | undefined>();
  const [emblaApi, setEmblaApi] = createSignal<EmblaCarouselType | undefined>();

  createEffect(
    on(viewportEl, (viewport) => {
      if (!viewport) return;
      const api = EmblaCarousel(viewport, {
        align: "start",
        loop: false,
        containScroll: "trimSnaps",
        slidesToScroll: 1,
        duration: reduceMotion() ? 0 : 24,
      });
      setEmblaApi(api);
      onCleanup(() => {
        api.destroy();
        if (emblaApi() === api) setEmblaApi(undefined);
      });
    }),
  );

  const [canPrev, setCanPrev] = createSignal(false);
  const [canNext, setCanNext] = createSignal(false);

  createEffect(() => {
    const api = emblaApi();
    if (!api) {
      setCanPrev(false);
      setCanNext(false);
      return;
    }
    const sync = () => {
      setCanPrev(api.canScrollPrev());
      setCanNext(api.canScrollNext());
    };
    api.on("select", sync);
    api.on("reInit", sync);
    sync();
    onCleanup(() => {
      api.off("select", sync);
      api.off("reInit", sync);
    });
  });

  const itemsKey = () =>
    props.section.items.map((item) => `${item.mediaType}:${item.id}`).join("|");

  createEffect(
    on(
      itemsKey,
      () => {
        queueMicrotask(() => {
          const api = emblaApi();
          if (api) api.reInit();
        });
      },
      { defer: true },
    ),
  );

  const scrollPrev = () => emblaApi()?.scrollPrev();
  const scrollNext = () => emblaApi()?.scrollNext();

  const handleFocusIn = (event: FocusEvent) => {
    const api = emblaApi();
    if (!api) return;
    const target = event.target as HTMLElement | null;
    const slide = target?.closest<HTMLElement>(".ch-carousel__slide");
    if (!slide) return;
    const index = api.slideNodes().indexOf(slide);
    if (index < 0) return;
    if (!api.slidesInView().includes(index)) api.scrollTo(index);
  };

  let wheelAccum = 0;
  let wheelTimer: number | undefined;
  let wheelLockUntil = 0;

  onCleanup(() => {
    if (wheelTimer !== undefined) window.clearTimeout(wheelTimer);
  });

  const handleWheel = (event: WheelEvent) => {
    if (!event.shiftKey) return;
    const api = emblaApi();
    if (!api) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (delta === 0) return;
    event.preventDefault();
    wheelAccum += delta;
    if (wheelTimer !== undefined) window.clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => {
      wheelAccum = 0;
      wheelTimer = undefined;
    }, 180);
    const now = performance.now();
    if (Math.abs(wheelAccum) < 24 || now < wheelLockUntil) return;
    if (wheelAccum > 0) api.scrollNext();
    else api.scrollPrev();
    wheelAccum = 0;
    wheelLockUntil = now + 120;
  };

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
          <div class="ch-carousel">
            <div
              class="ch-carousel__viewport"
              ref={(el) => setViewportEl(el)}
              onWheel={handleWheel}
              onFocusIn={handleFocusIn}
            >
              <div class="ch-carousel__track">
                <Show
                  when={props.section.items.length > 0}
                  fallback={
                    <For each={SKELETON_KEYS}>
                      {() => (
                        <div class="ch-carousel__slide">
                          <div class="ch-skeleton" aria-hidden="true" />
                        </div>
                      )}
                    </For>
                  }
                >
                  <For each={props.section.items}>
                    {(item, index) => (
                      <div class="ch-carousel__slide">
                        {props.section.numbered ? (
                          <Top10Card
                            item={item}
                            rank={index() + 1}
                            addedToday={props.isAddedToday(item)}
                            onOpen={props.onOpen}
                          />
                        ) : (
                          <NetflixCard
                            item={item}
                            tmdbToken={props.tmdbToken}
                            onOpen={() => props.onOpen(item)}
                          />
                        )}
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>
            <Show when={props.section.items.length > 0}>
              <button
                type="button"
                class="ch-carousel__arrow ch-carousel__arrow--prev focusable"
                aria-label={`Anterior: ${props.section.title}`}
                aria-disabled={canPrev() ? "false" : "true"}
                disabled={!canPrev()}
                onClick={scrollPrev}
              >
                <ChevronLeftIcon size={22} />
              </button>
              <button
                type="button"
                class="ch-carousel__arrow ch-carousel__arrow--next focusable"
                aria-label={`Próximo: ${props.section.title}`}
                aria-disabled={canNext() ? "false" : "true"}
                disabled={!canNext()}
                onClick={scrollNext}
              >
                <ChevronRightIcon size={22} />
              </button>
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
        active={() => props.activeNav?.() ?? "home"}
        profileOpen={props.profileOpen}
        profileMenu={props.profileMenu}
        onNavigate={(id) => props.onNavigate(id)}
        onOpenSearch={() => props.onOpenSearch()}
        onToggleProfile={() => props.onToggleProfile()}
      />

          <HeroSlider
        slides={props.heroSlides.length > 0 ? props.heroSlides : props.hero ? [props.hero] : []}
        tmdbToken={props.tmdbToken}
        homeLoading={props.loading}
        homeError={props.heroError}
        hasTmdb={props.hasTmdb}
        onRetry={() => props.onRetry()}
        onWatch={(event, item) => props.onWatch(event, item)}
        onOpenInfo={(event, item) => props.onOpenInfo(event, item)}
      />

      <main class="ch-main">
        <For each={props.rows}>
          {(section) => (
            <RowSection
              section={section}
              tmdbToken={props.tmdbToken}
              isOriginal={props.isOriginal}
              isAddedToday={props.isAddedToday}
              onOpen={(item) => props.onOpenItem(item)}
            />
          )}
        </For>

        <Show when={props.showInfinite !== false}>
        <section class="ch-row ch-row--infinite" aria-labelledby="ch-infinite-title">
          <div class="ch-row__head">
            <h2 id="ch-infinite-title" class="ch-row__title">{props.infiniteTitle}</h2>
          </div>
          <div class="viewport-card-grid">
            <For each={props.infiniteItems}>
              {(item) => (
                <ViewportCard>
                  <NetflixCard item={item} tmdbToken={props.tmdbToken} onOpen={() => props.onOpenItem(item)} />
                </ViewportCard>
              )}
            </For>
          </div>
          <Show when={props.infiniteLoading}>
            <div class="ch-row__loading" role="status">Carregando mais títulos…</div>
          </Show>
          <Show when={props.infiniteHasMore}>
            <div ref={props.infiniteSentinelRef} class="infinite-sentinel" aria-hidden="true" />
          </Show>
        </section>
        </Show>
      </main>
    </>
  );
}
