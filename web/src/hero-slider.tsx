import type { EmblaOptionsType, EmblaPluginType } from "embla-carousel";
import Autoplay from "embla-carousel-autoplay";
import createEmblaCarousel from "embla-carousel-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { fetchTitleExtras, fetchTmdbLogo, type UnifiedTitle } from "./catalog";
import { ageColor, ageTextColor } from "./cards";
import { ChevronLeftIcon, ChevronRightIcon, PlayIcon, SettingsIcon } from "./icons";

type HeroSliderProps = {
  slides: UnifiedTitle[];
  tmdbToken: string;
  homeLoading: boolean;
  homeError: string;
  hasTmdb: boolean;
  onRetry: () => void;
  onWatch: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenInfo: (event: MouseEvent, item: UnifiedTitle) => void;
};

const MAX_SLIDES = 5;
const AUTOPLAY_DELAY_MS = 10_000;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function slideId(slide: UnifiedTitle, index: number): string {
  return `hero-slide-${slide.mediaType}-${slide.id}-${index}`;
}

export function HeroSlider(props: HeroSliderProps) {
  const slides = createMemo(() => props.slides.slice(0, MAX_SLIDES));
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  const [slideMeta, setSlideMeta] = createSignal<Record<string, { logoUrl: string | null; certification: string }>>({});
  const requestedMeta = new Set<string>();

  const keyFor = (slide: UnifiedTitle) => `${slide.mediaType}:${slide.id}`;

  createEffect(() => {
    const currentSlides = slides();
    const token = props.tmdbToken.trim();
    if (!token) return;
    for (const slide of currentSlides) {
      const key = keyFor(slide);
      if (slideMeta()[key] || requestedMeta.has(key)) continue;
      requestedMeta.add(key);
      void Promise.all([
        slide.logoUrl ? Promise.resolve(slide.logoUrl) : fetchTmdbLogo(slide.mediaType, slide.id, token),
        fetchTitleExtras({ id: slide.id, mediaType: slide.mediaType }, token),
      ]).then(([logoUrl, extras]) => {
        setSlideMeta((prev) => ({ ...prev, [key]: { logoUrl, certification: extras.certification || "L" } }));
      });
    }
  });

  const options = createMemo<EmblaOptionsType>(() => ({
    loop: slides().length > 1,
    align: "start",
    containScroll: "trimSnaps",
    duration: 28,
  }));

  const plugins = createMemo<EmblaPluginType[]>(() => {
    if (slides().length <= 1 || prefersReducedMotion()) return [];
    return [
      Autoplay({
        delay: AUTOPLAY_DELAY_MS,
        stopOnInteraction: false,
        stopOnMouseEnter: true,
        stopOnFocusIn: true,
        playOnInit: true,
      }),
    ];
  });

  const [viewportRef, emblaApi] = createEmblaCarousel(options, plugins);

  createEffect(() => {
    const api = emblaApi();
    if (!api) {
      setSelectedIndex(0);
      return;
    }

    const syncSelected = () => {
      setSelectedIndex(api.selectedScrollSnap());
    };
    api.on("select", syncSelected);
    api.on("reInit", syncSelected);
    syncSelected();

    onCleanup(() => {
      api.off("select", syncSelected);
      api.off("reInit", syncSelected);
    });
  });

  const handlePrev = () => {
    emblaApi()?.scrollPrev();
  };

  const handleNext = () => {
    emblaApi()?.scrollNext();
  };

  const handleSelect = (index: number) => {
    emblaApi()?.scrollTo(index);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      emblaApi()?.scrollPrev();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      emblaApi()?.scrollNext();
    }
  };

  return (
    <Show
      when={slides().length > 0}
      fallback={
        <div class="hero-scrim-wrap">
          <div class="hero-scrim-v" />
          <div class="hero-scrim-h" />
          <div class="hero-content">
            <div class="hero-info">
              <h1 class="hero-title">{props.homeLoading ? "Carregando catálogo..." : "Seu catálogo pessoal."}</h1>
              <p class="hero-overview">
                {props.homeError || "Conectado a TMDB, Fanart.tv, OMDb e TVMaze com cache local e player sem perda."}
              </p>
              <Show when={!props.hasTmdb || props.homeError}>
                <div class="hero-actions">
                  <button type="button" class="btn btn--red focusable" onClick={props.onRetry}>
                    <SettingsIcon size={18} />
                    <span>Tentar novamente</span>
                  </button>
                </div>
              </Show>
            </div>
          </div>
        </div>
      }
    >
      <div
        class="hero-slider"
        role="region"
        aria-roledescription="carrossel"
        aria-label="Destaques"
        onKeyDown={handleKeyDown}
      >
        <div class="hero-slider__viewport" ref={viewportRef}>
          <div class="hero-slider__track">
            <For each={slides()}>
              {(slide, index) => {
                const isActive = () => index() === selectedIndex();
                const meta = () => slideMeta()[keyFor(slide)];
                const logo = () => slide.logoUrl || meta()?.logoUrl;
                const certification = () => meta()?.certification;
                const slideLabel = `${index() + 1} de ${slides().length}: ${slide.title}`;
                return (
                  <article
                    id={slideId(slide, index())}
                    class="hero-slider__slide"
                    role="group"
                    aria-roledescription="slide"
                    aria-label={slideLabel}
                    aria-hidden={!isActive()}
                  >
                    <Show when={slide.backdropUrl || slide.posterUrl}>
                      {(src) => (
                        <img
                          class="hero-bg"
                          src={src()}
                          alt=""
                          width="1280"
                          height="720"
                          loading={index() === 0 ? "eager" : "lazy"}
                          fetchpriority={index() === 0 ? "high" : undefined}
                          decoding="async"
                        />
                      )}
                    </Show>
                    <div class="hero-scrim-v" />
                    <div class="hero-scrim-h" />

                    <div class="hero-content">
                      <div class="hero-info">
                        <Show when={logo()} fallback={<h1 class="hero-title">{slide.title}</h1>}>
                          {(logoSrc) => (
                            <img
                              class="hero-logo"
                              src={logoSrc()}
                              alt={slide.title}
                              loading={index() === 0 ? "eager" : "lazy"}
                              decoding="async"
                            />
                          )}
                        </Show>

                        <Show when={slide.imdbRating || slide.voteAverage || certification()}>
                          <div class="hero-rating-pills">
                            <Show when={slide.imdbRating || slide.voteAverage}>
                              <span class="hero-rating-pill">
                                ★ {slide.imdbRating || slide.voteAverage?.toFixed(1)}
                              </span>
                            </Show>
                            <Show when={certification()}>
                              {(cert) => (
                                <span
                                  class="hero-age-pill"
                                  style={{ background: ageColor(cert()), color: ageTextColor(cert()) }}
                                >
                                  {cert()}
                                </span>
                              )}
                            </Show>
                          </div>
                        </Show>

                        <div class="hero-meta">
                          <Show when={(slide.genres || []).length > 0}>
                            <span>{(slide.genres || []).slice(0, 2).join(" • ")}</span>
                            <span class="hero-meta__sep">•</span>
                          </Show>
                          <span>{slide.year}</span>
                          <Show when={slide.runtimeLabel && slide.runtimeLabel !== "N/D"}>
                            <span class="hero-meta__sep">•</span>
                            <span>{slide.runtimeLabel}</span>
                          </Show>
                        </div>

                        <p class="hero-overview">{slide.overview || "Sinopse não disponível."}</p>

                        <div class="hero-actions">
                          <button
                            type="button"
                            class="btn btn--primary focusable"
                            classList={{ "nav-item": isActive() }}
                            tabIndex={isActive() ? 0 : -1}
                            aria-label={`Assistir ${slide.title}`}
                            onClick={(event) => props.onWatch(event, slide)}
                          >
                            <PlayIcon size={22} />
                            <span>Assistir</span>
                          </button>
                          <button
                            type="button"
                            class="btn btn--secondary focusable"
                            classList={{ "nav-item": isActive() }}
                            tabIndex={isActive() ? 0 : -1}
                            aria-label={`Mais informações sobre ${slide.title}`}
                            onClick={(event) => props.onOpenInfo(event, slide)}
                          >
                            <span>Mais informações</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </article>
                );
              }}
            </For>
          </div>
        </div>

        <Show when={slides().length > 1}>
          <button
            type="button"
            class="hero-slider__arrow hero-slider__arrow--prev nav-item focusable"
            aria-label="Destaque anterior"
            onClick={handlePrev}
          >
            <ChevronLeftIcon size={24} />
          </button>
          <button
            type="button"
            class="hero-slider__arrow hero-slider__arrow--next nav-item focusable"
            aria-label="Próximo destaque"
            onClick={handleNext}
          >
            <ChevronRightIcon size={24} />
          </button>

          <div class="hero-slider__dots" role="group" aria-label="Selecionar destaque">
            <For each={slides()}>
              {(slide, index) => (
                <button
                  type="button"
                  class="hero-slider__dot nav-item focusable"
                  classList={{ "is-active": index() === selectedIndex() }}
                  aria-current={index() === selectedIndex() ? "true" : undefined}
                  aria-controls={slideId(slide, index())}
                  aria-label={`Ir para destaque ${index() + 1}: ${slide.title}`}
                  onClick={() => handleSelect(index())}
                />
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}
