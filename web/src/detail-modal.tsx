import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { trapDialogFocus } from "./dialog-focus";
import { bytes, type Stream } from "./api";
import { MSLoader } from "../../msflix-motion/src/kit/MSLoader";
import type { TitleExtras, UnifiedEpisode, UnifiedSeason, UnifiedTitle } from "./catalog";
import { ageColor, ageTextColor } from "./cards";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DownloadIcon,
  PlayIcon,
  PlusIcon,
  ThumbsUpIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons";

const modalBackdropUrl = (url: string | null) =>
  url?.replace(/\/t\/p\/w(?:342|500|780)\//, "/t/p/w1280/") || null;

export type SeasonDropdownProps = {
  seasons: UnifiedSeason[];
  selectedSeason: number;
  disabled?: boolean;
  onSelect: (seasonNumber: number) => void;
};

/**
 * Custom accessible season selector styled with the MSFLIX dark cinema tokens.
 * Supports mouse, touch, and full keyboard navigation (Arrows, Home, End, Enter, Escape).
 */
export function SeasonDropdown(props: SeasonDropdownProps) {
  const [open, setOpen] = createSignal(false);
  const [focusedIdx, setFocusedIdx] = createSignal(0);
  let rootEl: HTMLDivElement | undefined;
  let triggerEl: HTMLButtonElement | undefined;

  const selectedLabel = createMemo(() => {
    const found = props.seasons.find((s) => s.seasonNumber === props.selectedSeason);
    return found?.name || `Temporada ${props.selectedSeason}`;
  });

  const selectedIndex = createMemo(() => {
    const idx = props.seasons.findIndex((s) => s.seasonNumber === props.selectedSeason);
    return idx >= 0 ? idx : 0;
  });

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerEl?.focus();
  };

  const chooseIndex = (idx: number) => {
    const picked = props.seasons[idx];
    if (!picked) return;
    closeMenu(true);
    if (picked.seasonNumber !== props.selectedSeason) {
      props.onSelect(picked.seasonNumber);
    }
  };

  const openMenu = (startIdx?: number) => {
    if (props.disabled || props.seasons.length === 0) return;
    setFocusedIdx(startIdx ?? selectedIndex());
    setOpen(true);
  };

  createEffect(() => {
    if (!open()) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (rootEl && target && rootEl.contains(target)) return;
      closeMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    });
  });

  onMount(() => {
    onCleanup(() => setOpen(false));
  });

  const handleTriggerKeyDown = (event: KeyboardEvent) => {
    if (props.disabled || props.seasons.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (!open()) {
        openMenu(selectedIndex());
      } else {
        setFocusedIdx((prev) => (prev + 1) % props.seasons.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (!open()) {
        openMenu(selectedIndex());
      } else {
        setFocusedIdx((prev) => (prev - 1 + props.seasons.length) % props.seasons.length);
      }
      return;
    }
    if (event.key === "Home" && open()) {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIdx(0);
      return;
    }
    if (event.key === "End" && open()) {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIdx(props.seasons.length - 1);
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && open()) {
      event.preventDefault();
      event.stopPropagation();
      chooseIndex(focusedIdx());
    }
  };

  return (
    <div ref={(el) => (rootEl = el)} class="dm-dropdown">
      <button
        ref={(el) => (triggerEl = el)}
        type="button"
        class="dm-dropdown__trigger nav-item focusable"
        aria-haspopup="listbox"
        aria-expanded={open()}
        aria-label="Selecionar temporada"
        disabled={props.disabled || props.seasons.length === 0}
        onClick={() => (open() ? closeMenu(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <span>{selectedLabel()}</span>
        <ChevronDownIcon size={20} class="dm-dropdown__chevron" />
      </button>

      <Show when={open()}>
        <div
          class="dm-dropdown__menu"
          role="listbox"
          aria-label="Temporadas"
          data-lenis-prevent
        >
          <For each={props.seasons}>
            {(season, idx) => {
              const isSelected = () => season.seasonNumber === props.selectedSeason;
              const isFocused = () => idx() === focusedIdx();
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected()}
                  class="dm-dropdown__option focusable"
                  classList={{
                    "is-selected": isSelected(),
                    "is-focused": isFocused(),
                  }}
                  onMouseEnter={() => setFocusedIdx(idx())}
                  onClick={() => chooseIndex(idx())}
                >
                  <span class="dm-dropdown__option-label">
                    <Show when={isSelected()}>
                      <span class="dm-dropdown__option-accent" aria-hidden="true" />
                    </Show>
                    <span>{season.name || `Temporada ${season.seasonNumber}`}</span>
                  </span>
                  <span class="dm-dropdown__option-meta">
                    <Show when={season.episodeCount > 0}>
                      <span>{season.episodeCount} ep.</span>
                    </Show>
                    <Show when={isSelected()}>
                      <CheckIcon size={15} />
                    </Show>
                  </span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}

export type DetailModalProps = {
  item: UnifiedTitle;
  extras: TitleExtras | null;
  loading: boolean;
  topRank: number | null;
  inMyList: boolean;
  liked: boolean;
  modalMuted: boolean;
  videoReady: boolean;
  modalIdle: boolean;
  streamsLoading: boolean;
  streamMessage: string;
  streams: Stream[];
  selectedSeason: number;
  seasonEpisodes: UnifiedEpisode[];
  episodesLoading: boolean;
  selectedEpisode: UnifiedEpisode | null;
  similarTitles: UnifiedTitle[];
  recommendationsHighlight: boolean;
  isInMyList: (item: { id: number; mediaType: string }) => boolean;
  setModalBackdropEl: (el: HTMLDivElement) => void;
  setModalVideoEl: (el: HTMLVideoElement) => void;
  onModalScroll: () => void;
  onResetIdle: () => void;
  onVideoLoadedData: () => void;
  onVideoCanPlay: () => void;
  onVideoError: () => void;
  onClose: () => void;
  onWatch: () => void;
  onDownload: () => Promise<string>;
  onToggleList: () => void;
  onToggleLike: () => void;
  onToggleMute: () => void;
  onOpenSettings: () => void;
  onOpenStream: (stream: Stream) => void;
  onSelectSeason: (seasonNumber: number) => void;
  onSelectEpisode: (episode: UnifiedEpisode) => void;
  onOpenSimilar: (item: UnifiedTitle) => void;
  onToggleSimilarList: (item: UnifiedTitle) => void;
};

function formatCertificationPill(rawCert: string): string {
  const clean = rawCert.trim();
  if (!clean || clean.toUpperCase() === "L") return "L";
  return clean;
}

function formatCertificationDesc(rawCert: string): string {
  const clean = rawCert.trim();
  if (!clean || clean.toUpperCase() === "L") return "Livre para todos os públicos";
  return /^\d+$/.test(clean)
    ? `Não recomendado para menores de ${clean} anos`
    : `Classificação ${clean}`;
}

/**
 * Unified title detail modal matching design/modal_serie (screen.png + DESIGN.md)
 * for both series/animes and movies, backed strictly by live catalog data.
 */
export function DetailModal(props: DetailModalProps) {
  const [showAllSimilar, setShowAllSimilar] = createSignal(false);
  const [downloadMsg, setDownloadMsg] = createSignal("");
  const [downloading, setDownloading] = createSignal(false);

  createEffect(() => {
    // Reset expanded state when switching to a different title inside the modal.
    void props.item.id;
    void props.item.mediaType;
    setShowAllSimilar(false);
    setDownloadMsg("");
  });

  const handleDownload = async () => {
    if (downloading()) return;
    setDownloading(true);
    setDownloadMsg("");
    try {
      setDownloadMsg(await props.onDownload());
    } catch (error) {
      setDownloadMsg(error instanceof Error ? error.message : "Não foi possível iniciar o download.");
    } finally {
      setDownloading(false);
    }
  };

  const cert = () => props.extras?.certification || "L";
  const certPill = () => formatCertificationPill(cert());
  const certDesc = () => formatCertificationDesc(cert());

  const isRecentRelease = () => {
    const year = Number(props.item.year);
    return Number.isFinite(year) && year >= new Date().getFullYear() - 1;
  };

  const seasonCountText = () => {
    if (props.item.mediaType !== "tv") return "";
    const count = props.item.seasons.length;
    if (count <= 0) return "";
    return `${count} ${count === 1 ? "temporada" : "temporadas"}`;
  };

  const movieRuntimeText = () => {
    if (props.item.mediaType !== "movie") return "";
    if (!props.item.runtimeMinutes) return "";
    return props.item.runtimeLabel;
  };

  const yearText = () => props.item.yearLabel || props.item.year || "";

  const qualityBadge = () => {
    const has4k = props.streams.some((s) => /4k|2160/i.test(s.quality || ""));
    return has4k ? "4K" : "HD";
  };

  const shortCast = () => {
    const list = props.extras?.cast || [];
    if (!list.length) return "—";
    if (list.length > 4) return `${list.slice(0, 4).join(", ")}, mais`;
    return list.join(", ");
  };

  const fullCast = () => {
    const list = props.extras?.cast || [];
    return list.length ? list.join(", ") : "—";
  };

  const genresText = () => (props.item.genres.length ? props.item.genres.join(", ") : "—");

  const keywordsShort = () => {
    const list = props.extras?.keywords || [];
    return list.length ? list.slice(0, 3).join(", ") : "—";
  };

  const keywordsAbout = () => {
    const list = props.extras?.keywords || [];
    return list.length ? list.slice(0, 4).join(", ") : "—";
  };

  const isSeriesLabel = () => (props.item.mediaType === "tv" ? "Esta série é:" : "Este filme é:");

  const activeEpisodeNum = () =>
    props.selectedEpisode?.episodeNumber ?? props.seasonEpisodes[0]?.episodeNumber ?? null;

  const visibleSimilar = createMemo(() =>
    showAllSimilar() ? props.similarTitles : props.similarTitles.slice(0, 3),
  );

  return (
    <div
      ref={props.setModalBackdropEl}
      class="modal-backdrop"
      data-lenis-prevent
      onClick={() => props.onClose()}
      onScroll={() => props.onModalScroll()}
    >
      <main
        class="detail-page dm-shell"
        ref={(el) => trapDialogFocus(el)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dm-hero-title"
        onClick={(event) => event.stopPropagation()}
        onMouseMove={() => props.onResetIdle()}
      >
        {/* Hero Banner */}
        <div class="dm-hero">
          <video
            ref={props.setModalVideoEl}
            class="dm-hero__video"
            muted
            loop
            playsinline
            preload="metadata"
            onLoadedData={() => props.onVideoLoadedData()}
            onCanPlay={() => props.onVideoCanPlay()}
            onError={() => props.onVideoError()}
          />
          <Show when={modalBackdropUrl(props.extras?.titledBackdrop || props.item.backdropUrl || props.item.posterUrl)}>
            {(src) => (
              <img
                class="dm-hero__img"
                classList={{ "is-hidden": props.videoReady }}
                src={src()!}
                alt={`Cena de ${props.item.title}`}
                fetchpriority="high"
                decoding="async"
              />
            )}
          </Show>
          <div class="dm-hero__scrim-v" classList={{ "is-idle": props.modalIdle }} aria-hidden="true" />
          <div class="dm-hero__scrim-h" classList={{ "is-idle": props.modalIdle }} aria-hidden="true" />

          <div class="dm-hero__top">
            <button
              type="button"
              class="dm-close-btn nav-item focusable"
              aria-label="Fechar detalhes"
              onClick={() => props.onClose()}
            >
              <CloseIcon size={22} />
            </button>
          </div>

          <div class="dm-hero__bottom" classList={{ "is-idle": props.modalIdle }}>
            <h1 id="dm-hero-title" class="dm-hero__title">
              <Show when={props.item.logoUrl} fallback={props.item.title}>
                {(logo) => <img class="dm-hero__logo" src={logo()} alt={props.item.title} decoding="async" />}
              </Show>
            </h1>

            <div class="dm-hero__actions">
              <div class="dm-hero__actions-left">
                <button
                  type="button"
                  class="dm-cta-play nav-item focusable"
                  disabled={props.streamsLoading}
                  onClick={() => props.onWatch()}
                >
                  <PlayIcon size={24} />
                  <span>{props.streamsLoading ? "BUSCANDO..." : "ASSISTIR"}</span>
                </button>

                <button
                  type="button"
                  class="dm-circle-btn nav-item focusable"
                  classList={{ "is-active": props.inMyList }}
                  aria-label={props.inMyList ? "Remover da Minha lista" : "Adicionar à Minha lista"}
                  aria-pressed={props.inMyList}
                  title="Minha lista"
                  onClick={() => props.onToggleList()}
                >
                  <Show when={props.inMyList} fallback={<PlusIcon size={22} />}>
                    <CheckIcon size={22} />
                  </Show>
                </button>

                <button
                  type="button"
                  class="dm-circle-btn nav-item focusable"
                  classList={{ "is-liked": props.liked }}
                  aria-label="Gostei"
                  aria-pressed={props.liked}
                  title="Gostei"
                  onClick={() => props.onToggleLike()}
                >
                  <ThumbsUpIcon size={20} />
                </button>

                <Show when={props.item.mediaType === "movie"}>
                  <button
                    type="button"
                    class="dm-circle-btn nav-item focusable"
                    aria-label="Baixar filme"
                    title="Baixar filme"
                    disabled={downloading()}
                    onClick={() => void handleDownload()}
                  >
                    <DownloadIcon size={20} />
                  </button>
                </Show>
              </div>

              <Show when={props.extras?.trailerKey}>
                <button
                  type="button"
                  class="dm-circle-btn nav-item focusable"
                  aria-label={props.modalMuted ? "Ativar som" : "Silenciar"}
                  onClick={() => props.onToggleMute()}
                >
                  <Show when={props.modalMuted} fallback={<VolumeUpIcon size={20} />}>
                    <VolumeOffIcon size={20} />
                  </Show>
                </button>
              </Show>
            </div>
          </div>
        </div>

        {/* Detail Body */}
        <div class="dm-body">
          {/* Metadata 2-Column Block */}
          <section aria-label="Informações do título" class="dm-meta-grid">
            <div class="dm-meta-main">
              <div class="dm-meta-facts">
                <Show when={isRecentRelease()}>
                  <span class="dm-status-new">Novo</span>
                </Show>
                <Show when={seasonCountText()}>
                  {(label) => <span class="dm-fact">{label()}</span>}
                </Show>
                <Show when={movieRuntimeText()}>
                  {(label) => <span class="dm-fact">{label()}</span>}
                </Show>
                <Show when={yearText()}>
                  {(year) => <span class="dm-fact">{year()}</span>}
                </Show>
                <span class="dm-pill dm-pill--compact">{qualityBadge()}</span>
                <span
                  class="dm-pill dm-pill--rating dm-pill--compact"
                  style={{ background: ageColor(cert()), color: ageTextColor(cert()), "border-color": ageColor(cert()) }}
                >
                  {certPill()}
                </span>
              </div>

              <Show when={props.topRank}>
                {(rank) => (
                  <div class="dm-top10-row">
                    <span class="dm-top10-badge" aria-label="Top 10">
                      <span class="dm-top10-badge__top">TOP</span>
                      <span class="dm-top10-badge__num">10</span>
                    </span>
                    <span class="dm-top10-label">
                      #{rank()} em {props.item.mediaType === "tv" ? "séries" : "filmes"} hoje
                    </span>
                  </div>
                )}
              </Show>

              <Show when={props.item.tagline}>
                {(tagline) => <p class="dm-tagline">{tagline()}</p>}
              </Show>

              <p class="dm-synopsis">
                {props.item.overview || (props.loading ? "Carregando sinopse..." : "Sinopse não disponível.")}
              </p>
            </div>

            <div class="dm-meta-side">
              <p class="dm-meta-line">
                <span class="dm-meta-line__label">Elenco: </span>
                {shortCast()}
              </p>
              <p class="dm-meta-line">
                <span class="dm-meta-line__label">Gêneros: </span>
                {genresText()}
              </p>
              <p class="dm-meta-line">
                <span class="dm-meta-line__label">{isSeriesLabel()} </span>
                {keywordsShort()}
              </p>
            </div>
          </section>

          <Show when={downloadMsg()}>
            <div class="inline-banner">
              <p role="status">{downloadMsg()}</p>
            </div>
          </Show>

          <Show when={props.streamMessage}>
            <div class="inline-banner">
              <p>{props.streamMessage}</p>
              <button
                type="button"
                class="btn btn--secondary btn--sm nav-item focusable"
                onClick={() => props.onOpenSettings()}
              >
                Configurações
              </button>
            </div>
          </Show>

          <Show when={props.streams.length > 0}>
            <section class="dm-streams" aria-label="Fontes disponíveis">
              <div class="dm-streams__head">
                <h2 class="dm-section-heading">Fontes disponíveis ({props.streams.length})</h2>
                <span class="dm-streams__hint">Use as setas e Enter para escolher</span>
              </div>
              <div class="dm-streams__list">
                <For each={props.streams}>
                  {(stream) => (
                    <button
                      type="button"
                      class="dm-stream-row nav-item focusable"
                      onClick={() => props.onOpenStream(stream)}
                    >
                      <span class="dm-stream-row__quality">{stream.quality || "Original"}</span>
                      <span class="dm-stream-row__name">{stream.file_name}</span>
                      <span class="dm-stream-row__meta">
                        {bytes(stream.size_bytes)} · {stream.mime_type}
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </section>
          </Show>

          {/* Episodes List (Series / Anime only) */}
          <Show when={props.item.mediaType === "tv"}>
            <section class="dm-episodes" aria-labelledby="dm-episodes-heading">
              <div class="dm-episodes__head">
                <h2 id="dm-episodes-heading" class="dm-section-heading">
                  Episódios
                </h2>

                <Show when={props.item.seasons.length > 0}>
                  <SeasonDropdown
                    seasons={props.item.seasons}
                    selectedSeason={props.selectedSeason}
                    disabled={props.episodesLoading}
                    onSelect={(seasonNum) => props.onSelectSeason(seasonNum)}
                  />
                </Show>
              </div>

              <Show
                when={!props.episodesLoading}
                fallback={
                  <div class="dm-episodes__loading" role="status" aria-label="Carregando episódios">
                    <MSLoader kind="ring" variant="icon" speed={1} delay={250} label="Carregando episódios" />
                  </div>
                }
              >
                <Show
                  when={props.seasonEpisodes.length > 0}
                  fallback={
                    <div class="empty-box">
                      <p>Nenhum episódio encontrado para esta temporada.</p>
                    </div>
                  }
                >
                  <div class="dm-episodes__list">
                    <For each={props.seasonEpisodes}>
                      {(ep) => {
                        const isActive = () => activeEpisodeNum() === ep.episodeNumber;
                        const thumb = () => ep.thumbnailUrl || props.item.backdropUrl || props.item.posterUrl;
                        return (
                          <button
                            type="button"
                            class="dm-episode-row nav-item focusable"
                            classList={{ "is-active": isActive() }}
                            aria-current={isActive() ? "true" : undefined}
                            onClick={() => props.onSelectEpisode(ep)}
                          >
                            <span class="dm-episode-row__num">{ep.episodeNumber}</span>

                            <div class="dm-episode-row__thumb">
                              <Show
                                when={thumb()}
                                fallback={
                                  <span class="dm-episode-row__thumb-fallback">Ep {ep.episodeNumber}</span>
                                }
                              >
                                {(src) => (
                                  <img
                                    src={src()}
                                    alt={`Episódio ${ep.episodeNumber}: ${ep.name}`}
                                    loading="lazy"
                                    decoding="async"
                                  />
                                )}
                              </Show>
                              <div class="dm-episode-row__play-overlay" aria-hidden="true">
                                <span class="dm-episode-row__play-circle">
                                  <PlayIcon size={22} />
                                </span>
                              </div>
                            </div>

                            <div class="dm-episode-row__info">
                              <div class="dm-episode-row__top">
                                <span class="dm-episode-row__title">{ep.name}</span>
                                <Show when={ep.runtimeMinutes}>
                                  {(mins) => <span class="dm-episode-row__duration">{mins()}m</span>}
                                </Show>
                              </div>
                              <Show when={ep.overview && ep.overview !== "Sinopse não disponível."}>
                                <p class="dm-episode-row__overview">{ep.overview}</p>
                              </Show>
                            </div>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </Show>
            </section>
          </Show>

          {/* More Like This (3-Column Grid) */}
          <section
            class="dm-similar detail-recommendations"
            classList={{ "is-highlighted": props.recommendationsHighlight }}
            aria-labelledby="dm-similar-heading"
          >
            <h2 id="dm-similar-heading" class="dm-section-heading">
              Títulos semelhantes
            </h2>

            <Show
              when={props.similarTitles.length > 0}
              fallback={<p class="dm-empty">Nenhum título semelhante disponível no momento.</p>}
            >
              <div class="dm-similar__grid">
                <For each={visibleSimilar()}>
                  {(similar) => {
                    const poster = () => similar.posterUrl || similar.backdropUrl;
                    const inList = () => props.isInMyList(similar);
                    return (
                      <article class="dm-similar-card">
                        <button
                          type="button"
                          class="dm-similar-card__media nav-item focusable"
                          aria-label={`Abrir detalhes: ${similar.title}`}
                          onClick={() => props.onOpenSimilar(similar)}
                        >
                          <Show
                            when={poster()}
                            fallback={<span class="dm-similar-card__fallback">{similar.title}</span>}
                          >
                            {(src) => (
                              <img
                                class="dm-similar-card__img"
                                src={src()}
                                alt={similar.title}
                                loading="lazy"
                                decoding="async"
                              />
                            )}
                          </Show>
                          <span class="dm-similar-card__scrim" aria-hidden="true" />
                        </button>

                        <div class="dm-similar-card__body">
                          <div class="dm-similar-card__top">
                            <div class="dm-similar-card__meta">
                              <span class="dm-pill dm-pill--rating dm-pill--compact">
                                {similar.mediaType === "tv" ? "Série" : "Filme"}
                              </span>
                              <span class="dm-pill dm-pill--compact">HD</span>
                              <Show when={similar.year || similar.yearLabel}>
                                {(yr) => <span class="dm-fact">{yr()}</span>}
                              </Show>
                            </div>

                            <button
                              type="button"
                              class="dm-similar-card__list-btn nav-item focusable"
                              aria-label={
                                inList()
                                  ? `Remover ${similar.title} da Minha lista`
                                  : `Adicionar ${similar.title} à Minha lista`
                              }
                              aria-pressed={inList()}
                              onClick={() => props.onToggleSimilarList(similar)}
                            >
                              <Show when={inList()} fallback={<PlusIcon size={18} />}>
                                <CheckIcon size={18} />
                              </Show>
                            </button>
                          </div>

                          <p class="dm-similar-card__overview">
                            {similar.overview || "Sinopse não disponível."}
                          </p>
                        </div>
                      </article>
                    );
                  }}
                </For>
              </div>

              <Show when={props.similarTitles.length > 3}>
                <div class="dm-similar__divider-wrap">
                  <div class="dm-similar__divider" aria-hidden="true" />
                  <button
                    type="button"
                    class="dm-similar__expand-btn nav-item focusable"
                    classList={{ "is-expanded": showAllSimilar() }}
                    aria-expanded={showAllSimilar()}
                    aria-label={
                      showAllSimilar()
                        ? "Mostrar menos títulos semelhantes"
                        : "Mostrar mais títulos semelhantes"
                    }
                    onClick={() => setShowAllSimilar(!showAllSimilar())}
                  >
                    <ChevronDownIcon size={22} />
                  </button>
                </div>
              </Show>
            </Show>
          </section>

          {/* About Footer Section */}
          <section aria-labelledby="dm-about-heading" class="dm-about">
            <h2 id="dm-about-heading" class="dm-section-heading">
              Sobre {props.item.title}
            </h2>
            <div class="dm-about__rows">
              <Show when={props.extras?.directors.length}>
                <p class="dm-about__line">
                  <span class="dm-about__label">
                    {props.item.mediaType === "tv" ? "Criação / Direção: " : "Direção: "}
                  </span>
                  {props.extras!.directors.join(", ")}
                </p>
              </Show>
              <Show when={props.extras?.writers.length}>
                <p class="dm-about__line">
                  <span class="dm-about__label">Roteiro: </span>
                  {props.extras!.writers.join(", ")}
                </p>
              </Show>
              <p class="dm-about__line">
                <span class="dm-about__label">Elenco: </span>
                {fullCast()}
              </p>
              <p class="dm-about__line">
                <span class="dm-about__label">Gêneros: </span>
                {genresText()}
              </p>
              <p class="dm-about__line">
                <span class="dm-about__label">{isSeriesLabel()} </span>
                {keywordsAbout()}
              </p>
              <div class="dm-about__cert">
                <span class="dm-about__label">Classificação etária:</span>
                <span
                  class="dm-about__cert-pill"
                  style={{ background: ageColor(cert()), color: ageTextColor(cert()), "border-color": ageColor(cert()) }}
                >
                  {certPill()}
                </span>
                <span class="dm-about__line">{certDesc()}</span>
              </div>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
