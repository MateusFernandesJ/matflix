import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { fetchTitledBackdrop, type UnifiedTitle } from "./catalog";
import { ChevronLeftIcon, ChevronRightIcon, SnowflakeIcon } from "./icons";

function ChristmasCard(props: {
  item: UnifiedTitle;
  tmdbToken: string;
  active: boolean;
  onFocus: () => void;
  onOpen: () => void;
}) {
  const [imageUrl, setImageUrl] = createSignal<string | null>(props.item.backdropUrl || props.item.posterUrl);
  let cardEl!: HTMLButtonElement;

  onMount(() => {
    const fallback = props.item.backdropUrl || props.item.posterUrl;
    setImageUrl(fallback);
    if (!props.tmdbToken.trim()) return;
    let active = true;
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              if (!entries.some((entry) => entry.isIntersecting)) return;
              observer?.disconnect();
              fetchTitledBackdrop({ id: props.item.id, mediaType: props.item.mediaType }, props.tmdbToken)
                .then((url) => {
                  if (active && url) setImageUrl(url);
                })
                .catch(() => undefined);
            },
            { rootMargin: "250px" },
          )
        : null;
    if (observer) {
      observer.observe(cardEl);
      onCleanup(() => {
        active = false;
        observer.disconnect();
      });
    } else {
      fetchTitledBackdrop({ id: props.item.id, mediaType: props.item.mediaType }, props.tmdbToken)
        .then((url) => {
          if (active && url) setImageUrl(url);
        })
        .catch(() => undefined);
    }
  });

  const resolvedSrc = () => {
    const url = imageUrl();
    if (!url) return null;
    return url.includes("/w780/") ? url.replace("/w780/", "/w342/") : url;
  };

  return (
    <button
      ref={cardEl}
      type="button"
      data-christmas-title={props.item.title}
      aria-selected={props.active ? "true" : "false"}
      class="christmas-card nav-item focusable"
      classList={{ "is-active": props.active }}
      onFocus={props.onFocus}
      onClick={props.onOpen}
    >
      <Show when={resolvedSrc()} fallback={<div class="poster-card__fallback">{props.item.title}</div>}>
        {(src) => (
          <img
            src={src()}
            alt={props.item.title}
            class="christmas-card__img"
            width="342"
            height="192"
            loading="lazy"
            decoding="async"
          />
        )}
      </Show>
      <div class="christmas-card__scrim" aria-hidden="true" />
      <span class="christmas-card__title">{props.item.title}</span>
    </button>
  );
}

function ChristmasRow(props: {
  rowId: string;
  prevBtnId: string;
  nextBtnId: string;
  ariaLabelPrefix: string;
  items: UnifiedTitle[];
  tmdbToken: string;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const [activeIdx, setActiveIdx] = createSignal(0);
  let rowEl!: HTMLDivElement;
  let targetScroll = 0;

  createEffect(() => {
    const len = props.items.length;
    if (len === 0) {
      setActiveIdx(0);
    } else if (activeIdx() >= len) {
      setActiveIdx(0);
    }
  });

  const cards = (): HTMLElement[] =>
    rowEl ? Array.from(rowEl.querySelectorAll<HTMLElement>(".christmas-card")) : [];

  const getStep = () => {
    const list = cards();
    if (list.length >= 2) {
      return list[1].offsetLeft - list[0].offsetLeft;
    }
    return list[0] ? list[0].offsetWidth + 16 : 220;
  };

  const getMaxScroll = () => (rowEl ? Math.max(0, rowEl.scrollWidth - rowEl.clientWidth) : 0);

  const updateActiveRing = (idx: number) => {
    const len = props.items.length;
    if (!len) return;
    setActiveIdx(((idx % len) + len) % len);
  };

  const scrollByDirection = (dir: number) => {
    const list = cards();
    if (!rowEl || !list.length) return;
    const step = getStep();
    const maxScroll = getMaxScroll();
    targetScroll = Math.max(0, Math.min(maxScroll, rowEl.scrollLeft));

    if (dir > 0) {
      targetScroll = targetScroll >= maxScroll - 2 ? 0 : Math.min(maxScroll, targetScroll + step);
    } else {
      targetScroll = targetScroll <= 2 ? maxScroll : Math.max(0, targetScroll - step);
    }

    rowEl.scrollTo({ left: targetScroll, behavior: "smooth" });
    updateActiveRing(activeIdx() + dir);
  };

  const ensureCardVisible = (idx: number) => {
    updateActiveRing(idx);
    const list = cards();
    const activeCard = list[activeIdx()];
    if (!rowEl || !activeCard) return;
    const cardLeft = activeCard.offsetLeft;
    const cardRight = cardLeft + activeCard.offsetWidth;
    const viewLeft = rowEl.scrollLeft;
    const viewRight = viewLeft + rowEl.clientWidth;
    if (cardLeft < viewLeft) {
      targetScroll = Math.max(0, cardLeft - 4);
      rowEl.scrollTo({ left: targetScroll, behavior: "smooth" });
    } else if (cardRight > viewRight) {
      targetScroll = cardRight - rowEl.clientWidth + 4;
      rowEl.scrollTo({ left: targetScroll, behavior: "smooth" });
    }
  };

  return (
    <div class="christmas-row">
      <button
        id={props.prevBtnId}
        type="button"
        aria-label={`Filme anterior ${props.ariaLabelPrefix}`}
        class="christmas-row__arrow christmas-row__arrow--prev nav-item focusable"
        onClick={(e) => {
          e.preventDefault();
          scrollByDirection(-1);
        }}
      >
        <ChevronLeftIcon size={24} />
      </button>

      <div ref={rowEl} id={props.rowId} class="christmas-row__track no-scrollbar">
        <For each={props.items}>
          {(item, index) => (
            <ChristmasCard
              item={item}
              tmdbToken={props.tmdbToken}
              active={activeIdx() === index()}
              onFocus={() => ensureCardVisible(index())}
              onOpen={() => {
                updateActiveRing(index());
                props.onOpen(item);
              }}
            />
          )}
        </For>
      </div>

      <button
        id={props.nextBtnId}
        type="button"
        aria-label={`Próximo filme ${props.ariaLabelPrefix}`}
        class="christmas-row__arrow christmas-row__arrow--next nav-item focusable"
        onClick={(e) => {
          e.preventDefault();
          scrollByDirection(1);
        }}
      >
        <ChevronRightIcon size={24} />
      </button>
    </div>
  );
}

export function ChristmasShowcaseSection(props: {
  items: UnifiedTitle[];
  loading: boolean;
  tmdbToken: string;
  onOpen: (item: UnifiedTitle) => void;
}) {
  const splitRows = createMemo(() => {
    const list = props.items;
    if (list.length <= 6) {
      return { top: list, bottom: [] as UnifiedTitle[] };
    }
    const mid = Math.ceil(list.length / 2);
    return {
      top: list.slice(0, mid),
      bottom: list.slice(mid),
    };
  });

  return (
    <section aria-labelledby="christmas-movies-heading" class="christmas-showcase">
      <div class="christmas-showcase__bg" aria-hidden="true">
        <div class="christmas-showcase__glow" />
        <svg class="christmas-showcase__pattern" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <pattern id="christmas-motif" width="160" height="160" patternUnits="userSpaceOnUse">
              <path d="M36 22 L48 44 H41 L51 62 H21 L31 44 H24 Z" fill="currentColor" />
              <rect x="33.5" y="62" width="5" height="8" rx="1" fill="currentColor" />
              <g stroke="currentColor" stroke-width="1.8" stroke-linecap="round" transform="translate(116, 38)">
                <line x1="-10" y1="0" x2="10" y2="0" />
                <line x1="0" y1="-10" x2="0" y2="10" />
                <line x1="-7" y1="-7" x2="7" y2="7" />
                <line x1="7" y1="-7" x2="-7" y2="7" />
              </g>
              <path d="M122 96 L132 114 H126 L134 128 H110 L118 114 H112 Z" fill="currentColor" />
              <rect x="120" y="128" width="4" height="6" rx="1" fill="currentColor" />
              <g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" transform="translate(46, 118)">
                <line x1="-8" y1="0" x2="8" y2="0" />
                <line x1="0" y1="-8" x2="0" y2="8" />
                <line x1="-5.5" y1="-5.5" x2="5.5" y2="5.5" />
                <line x1="5.5" y1="-5.5" x2="-5.5" y2="5.5" />
              </g>
              <circle cx="82" cy="76" r="2" fill="#E50914" />
              <circle cx="16" cy="82" r="1.5" fill="currentColor" />
              <circle cx="146" cy="70" r="1.5" fill="#E50914" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#christmas-motif)" />
        </svg>
      </div>

      <div class="christmas-showcase__head">
        <div class="christmas-showcase__title-wrap">
          <div class="christmas-showcase__eyebrow">
            <SnowflakeIcon size={18} class="christmas-showcase__eyebrow-icon" />
            <span>Especial de Fim de Ano</span>
          </div>
          <h2 id="christmas-movies-heading" class="christmas-showcase__title">
            Melhores Filmes <span class="christmas-showcase__accent">de Natal</span>
          </h2>
        </div>
        <div class="christmas-showcase__indicators" aria-hidden="true">
          <span class="christmas-showcase__pill is-active" />
          <span class="christmas-showcase__pill" />
        </div>
      </div>

      <Show
        when={!props.loading || props.items.length > 0}
        fallback={
          <div class="christmas-showcase__rows">
            <div class="christmas-row__track no-scrollbar">
              <For each={[1, 2, 3, 4, 5, 6]}>{() => <div class="poster-card skeleton" />}</For>
            </div>
            <div class="christmas-row__track no-scrollbar">
              <For each={[1, 2, 3, 4, 5, 6]}>{() => <div class="poster-card skeleton" />}</For>
            </div>
          </div>
        }
      >
        <div class="christmas-showcase__rows">
          <ChristmasRow
            rowId="christmas-row-top"
            prevBtnId="christmas-top-prev"
            nextBtnId="christmas-top-next"
            ariaLabelPrefix="da fileira superior de Natal"
            items={splitRows().top}
            tmdbToken={props.tmdbToken}
            onOpen={props.onOpen}
          />
          <Show when={splitRows().bottom.length > 0}>
            <ChristmasRow
              rowId="christmas-row-bottom"
              prevBtnId="christmas-bottom-prev"
              nextBtnId="christmas-bottom-next"
              ariaLabelPrefix="da fileira inferior de Natal"
              items={splitRows().bottom}
              tmdbToken={props.tmdbToken}
              onOpen={props.onOpen}
            />
          </Show>
        </div>
      </Show>
    </section>
  );
}
