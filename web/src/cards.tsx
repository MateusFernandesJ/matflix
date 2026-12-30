import { For, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";

// Global queue: each mount job (a small batch of cards) runs in its own task,
// so one IntersectionObserver callback cannot mount a whole row at once.
const mountQueue: Array<() => void> = [];
let mountTimer = 0;
function enqueueMount(fn: () => void): void {
  mountQueue.push(fn);
  if (mountTimer) return;
  const run = () => {
    mountTimer = 0;
    const job = mountQueue.shift();
    if (job) job();
    if (mountQueue.length) mountTimer = window.setTimeout(run, 16);
  };
  mountTimer = window.setTimeout(run, 16);
}

/**
 * Renders its children in small batches only when the container gets close to
 * the viewport. `children` receives the current limit so callers can slice
 * their item list (e.g. `items.slice(0, limit)`). The first batch paints
 * before later batches mount, keeping each main-thread task small (TBT).
 */
export function LazyZone(props: {
  class?: string;
  rootMargin?: string;
  total?: number;
  batchSize?: number;
  children: (limit: number) => JSX.Element;
}) {
  const batch = () => Math.max(1, props.batchSize ?? 6);
  const [limit, setLimit] = createSignal(0);
  const [active, setActive] = createSignal(false);
  let pumping = false;
  let el!: HTMLDivElement;

  const pump = () => {
    if (pumping) return;
    const total = props.total ?? 0;
    if (!active() || limit() >= total) return;
    pumping = true;
    enqueueMount(() => {
      pumping = false;
      const nowTotal = props.total ?? 0;
      setLimit(Math.min(nowTotal, limit() + batch()));
      if (limit() < (props.total ?? 0)) pump();
    });
  };

  createEffect(() => {
    if (active()) pump();
  });
  createEffect(() => {
    const t = props.total ?? 0;
    if (active() && limit() < t) pump();
  });

  onMount(() => {
    if (typeof IntersectionObserver === "undefined") {
      setActive(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setActive(true);
      },
      { rootMargin: props.rootMargin ?? "240px 0px" },
    );
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  return (
    <div ref={el} class={props.class} classList={{ "is-lazy": limit() === 0 }}>
      {props.children(limit())}
    </div>
  );
}
import { fetchTitledBackdrop, fetchTitleExtras, videoUrl, type TitleExtras, type UnifiedTitle } from "./catalog";
import { CheckIcon, DropDownIcon, PlayIcon, PlusIcon, ThumbsUpIcon } from "./icons";

// One shared IntersectionObserver for every card: 200+ observers are expensive on first paint.
const backdropWatchers = new Map<Element, () => void>();
let sharedBackdropObserver: IntersectionObserver | null = null;
const viewportWatchers = new Map<Element, () => void>();
let sharedViewportObserver: IntersectionObserver | null = null;

function observeBackdrop(el: Element, cb: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb();
    return () => undefined;
  }
  if (!sharedBackdropObserver) {
    sharedBackdropObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const fn = backdropWatchers.get(entry.target);
          if (!fn) continue;
          backdropWatchers.delete(entry.target);
          sharedBackdropObserver?.unobserve(entry.target);
          fn();
        }
      },
      { rootMargin: "250px" },
    );
  }
  backdropWatchers.set(el, cb);
  sharedBackdropObserver.observe(el);
  return () => {
    if (backdropWatchers.delete(el)) sharedBackdropObserver?.unobserve(el);
  };
}

function observeViewport(el: Element, cb: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb();
    return () => undefined;
  }
  if (!sharedViewportObserver) {
    sharedViewportObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const work = viewportWatchers.get(entry.target);
          if (!work) continue;
          viewportWatchers.delete(entry.target);
          sharedViewportObserver?.unobserve(entry.target);
          work();
        }
      },
      { rootMargin: "480px 0px" },
    );
  }
  viewportWatchers.set(el, cb);
  sharedViewportObserver.observe(el);
  return () => {
    if (viewportWatchers.delete(el)) sharedViewportObserver?.unobserve(el);
  };
}

export function ViewportCard(props: { children: JSX.Element }) {
  const [visible, setVisible] = createSignal(false);
  let el!: HTMLDivElement;

  onMount(() => {
    const stop = observeViewport(el, () => setVisible(true));
    onCleanup(stop);
  });

  return (
    <div ref={el} class="viewport-card">
      <Show when={visible()} fallback={<div class="viewport-card__placeholder" aria-hidden="true" />}>
        {props.children}
      </Show>
    </div>
  );
}

const AGE_COLORS: Record<string, string> = {
  "10": "#3287BB",
  "12": "#f5c518",
  "14": "#E6782F",
  "16": "#D84A2F",
  "18": "#1A1818",
  L: "#529C4E",
};

export const ageColor = (cert: string) => AGE_COLORS[cert] || "#0080ff";
export const ageTextColor = (cert: string) => (cert === "12" ? "#111" : "#fff");

type NetflixCardProps = {
  item: UnifiedTitle;
  tmdbToken: string;
  showProgress?: boolean;
  inMyList?: boolean;
  imgSizes?: string;
  onOpen: () => void;
  onPlay?: () => void;
  onToggleList?: () => void;
};

export function NetflixCard(props: NetflixCardProps) {
  const [expanded, setExpanded] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [extras, setExtras] = createSignal<TitleExtras | null>(null);
  const [liked, setLiked] = createSignal(false);
  const [cardImage, setCardImage] = createSignal<string | null>(null);
  let slotEl!: HTMLDivElement;
  let video: HTMLVideoElement | undefined;
  let hoverTimer: number | undefined;
  let hoverVersion = 0;

  onMount(() => {
    const fallback = props.item.backdropUrl || props.item.posterUrl;
    if (!props.tmdbToken.trim()) {
      setCardImage(fallback);
      return;
    }
    const stop = observeBackdrop(slotEl, () => {
      fetchTitledBackdrop({ id: props.item.id, mediaType: props.item.mediaType }, props.tmdbToken)
        .then((url) => {
          // Resolve one source only: titlebackdrop when available, first catalog image otherwise.
          setCardImage(url || fallback);
        })
        .catch(() => setCardImage(fallback));
    });
    onCleanup(stop);
  });

  // Cards are ~175–240 px wide: request the w342 variant instead of the w780 hero size.
  const cardImageUrl = () => {
    const url = cardImage();
    if (!url) return null;
    return url.includes("/w780/") ? url.replace("/w780/", "/w342/") : url;
  };
  const cardSrcSet = () => {
    const url = cardImageUrl();
    if (!url || !/\/t\/p\/[^/]+\//.test(url)) return undefined;
    const base = url.replace(/\/t\/p\/[^/]+\//, "/t/p/");
    return `${base.replace("/t/p/", "/t/p/w185/")} 185w, ${base.replace("/t/p/", "/t/p/w300/")} 300w, ${base.replace("/t/p/", "/t/p/w342/")} 342w, ${base.replace("/t/p/", "/t/p/w500/")} 500w`;
  };
  const cert = () => extras()?.certification || "L";
  const progressPct = () => {
    const p = props.item.progress;
    if (!p || !Number.isFinite(p)) return 0;
    return Math.min(100, Math.max(8, Math.round(p * 100)));
  };

  const clearHoverTimer = () => {
    if (hoverTimer !== undefined) {
      window.clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  };

  const playTrailer = () => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const key = extras()?.trailerKey;
    if (!key || !video) return;
    if (video.dataset.key !== key) {
      video.dataset.key = key;
      video.src = videoUrl(key);
      video.preload = "auto";
      video.load();
    }
    video.muted = true;
    video.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
  };

  const handleEnter = () => {
    const current = ++hoverVersion;
    clearHoverTimer();
    // Expande após 0,6 segundo, como no teste-tmdb.html.
    hoverTimer = window.setTimeout(() => {
      if (current !== hoverVersion) return;
      setExpanded(true);
      // The video element mounts with the expanded panel, so play after expanding.
      if (extras()) playTrailer();
    }, 600);

    if (extras()) return;
    fetchTitleExtras({ id: props.item.id, mediaType: props.item.mediaType }, props.tmdbToken)
      .then((data) => {
        if (current !== hoverVersion) return;
        setExtras(data);
        if (expanded()) playTrailer();
      })
      .catch(() => undefined);
  };

  const stopPreview = () => {
    setPlaying(false);
    if (!video) return;
    video.pause();
    // Libera o buffer do trailer em vez de esperar o coletor de lixo.
    video.removeAttribute("src");
    video.load();
  };

  onCleanup(() => {
    hoverVersion += 1;
    clearHoverTimer();
    stopPreview();
  });

  const handleLeave = () => {
    hoverVersion += 1;
    clearHoverTimer();
    stopPreview();
    setExpanded(false);
  };

  return (
    <div
      ref={slotEl}
      class="card-slot"
      classList={{ "is-expanded": expanded(), "is-anime": props.item.isAnime }}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <div
        class="nf-card"
        onClick={(event) => {
          event.stopPropagation();
          props.onOpen();
        }}
      >
        <div class="media-box">
          <button
            type="button"
            class="nf-card__open nav-item focusable"
            aria-label={`Abrir detalhes: ${props.item.title}`}
            onClick={(event) => {
              event.stopPropagation();
              props.onOpen();
            }}
          />
          <Show
            when={cardImageUrl()}
            fallback={<div class="poster-card__fallback nf-fallback">{props.item.title}</div>}
          >
            {(src) => (
              <img
                class="backdrop"
                src={src()}
                srcset={cardSrcSet()}
                sizes={props.imgSizes ?? "(max-width: 600px) 45vw, 175px"}
                alt=""
                width="342"
                height="192"
                loading="lazy"
                decoding="async"
              />
            )}
          </Show>

          <Show when={expanded()}>
            <div class="video-container" classList={{ playing: playing() }}>
              <video
                ref={(el) => {
                  video = el;
                }}
                class="preview-video"
                muted
                loop
                playsinline
                preload="none"
                onError={() => setPlaying(false)}
              />
            </div>
          </Show>

          <div class="media-gradient" />

          <Show when={props.item.isAnime}>
            <div class="anime-card-title-shade" aria-hidden="true" />
            <div class="anime-card-title">{props.item.title}</div>
          </Show>

          <Show when={props.showProgress && progressPct() > 0}>
            <div class="poster-card__progress">
              <div style={{ transform: `scaleX(${progressPct() / 100})` }} />
            </div>
          </Show>
        </div>

        <Show when={expanded()}>
        <div class="info-panel">
          <div class="action-row">
            <div class="action-left">
              <button
                type="button"
                class="circle-btn play"
                title="Assistir"
                aria-label={`Assistir ${props.item.title}`}
                onClick={(event) => {
                  event.stopPropagation();
                  hoverVersion += 1;
                  clearHoverTimer();
                  setExpanded(false);
                  stopPreview();
                  (props.onPlay || props.onOpen)();
                }}
              >
                <PlayIcon size={12} />
              </button>
              <button
                type="button"
                class="circle-btn"
                title="Minha lista"
                aria-label={`Minha lista: ${props.item.title}`}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onToggleList?.();
                }}
              >
                <Show when={props.inMyList} fallback={<PlusIcon size={12} />}>
                  <CheckIcon size={12} />
                </Show>
              </button>
              <button
                type="button"
                class="circle-btn"
                title="Gostei"
                aria-label={`Gostei: ${props.item.title}`}
                classList={{ "is-liked": liked() }}
                onClick={(event) => {
                  event.stopPropagation();
                  setLiked(!liked());
                }}
              >
                <ThumbsUpIcon size={12} />
              </button>
            </div>
            <button
              type="button"
              class="circle-btn more-btn"
              title="Mais informações"
              aria-label={`Mais informações: ${props.item.title}`}
              onClick={(event) => {
                event.stopPropagation();
                props.onOpen();
              }}
            >
              <DropDownIcon size={12} />
            </button>
          </div>

          <div class="nf-meta-row">
            <span>{props.item.mediaType === "tv" ? "Série" : "Filme"}</span>
            <span class="age-badge" style={{ background: ageColor(cert()), color: ageTextColor(cert()) }}>
              {cert()}
            </span>
            <span>{props.item.runtimeLabel || (props.item.mediaType === "tv" ? "Série" : "Filme")}</span>
            <span class="hd-badge">HD</span>
          </div>

          <Show when={props.item.genres.length > 0}>
            <div class="nf-genres-row">
              <For each={props.item.genres.slice(0, 3)}>
                {(genre, index) => (
                  <>
                    <Show when={index() > 0}>
                      <span class="dot">•</span>
                    </Show>
                    <span>{genre}</span>
                  </>
                )}
              </For>
            </div>
          </Show>

          <div class="liked-row">
            <span class="liked-icon">
              <ThumbsUpIcon size={9} />
            </span>
            <span>
              {props.item.voteAverage && props.item.voteAverage >= 7
                ? "Mais curtidos"
                : props.item.imdbRating
                  ? `Nota ${props.item.imdbRating} no TMDB`
                  : "Título em alta"}
            </span>
          </div>
        </div>
        </Show>
      </div>
    </div>
  );
}
