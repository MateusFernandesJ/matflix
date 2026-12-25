import EmblaCarousel, { type EmblaCarouselType } from "embla-carousel";
import Autoplay from "embla-carousel-autoplay";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { UnifiedTitle } from "./catalog";
import { ChevronLeftIcon, ChevronRightIcon, InfoIcon, PlayIcon, SettingsIcon } from "./icons";

type HeroSliderProps = {
  slides: UnifiedTitle[];
  homeLoading: boolean;
  homeError: string;
  hasTmdb: boolean;
  onRetry: () => void;
  onWatch: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenInfo: (event: MouseEvent, item: UnifiedTitle) => void;
};

export function HeroSlider(props: HeroSliderProps) {
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  const [viewportEl, setViewportEl] = createSignal<HTMLDivElement | null>(null);
  let embla: EmblaCarouselType | undefined;

  const slideKey = createMemo(() => props.slides.map((s) => `${s.mediaType}:${s.id}`).join("|"));

  createEffect(() => {
    const viewport = viewportEl();
    const count = props.slides.length;
    void slideKey();

    if (embla) {
      embla.destroy();
      embla = undefined;
    }

    if (!viewport || count === 0) {
      setSelectedIndex(0);
      return;
    }

    const plugins =
      count > 1
        ? [
            Autoplay({
              delay: 6500,
              stopOnInteraction: false,
              stopOnMouseEnter: true,
              stopOnFocusIn: true,
            }),
          ]
        : [];

    const api = EmblaCarousel(
      viewport,
      {
        loop: count > 1,
        align: "start",
        duration: 28,
      },
      plugins,
    );
    embla = api;

    const syncSelected = () => {
      setSelectedIndex(api.selectedScrollSnap());
    };
    api.on("select", syncSelected);
    api.on("reInit", syncSelected);
    syncSelected();

    onCleanup(() => {
      api.off("select", syncSelected);
      api.off("reInit", syncSelected);
      api.destroy();
      if (embla === api) embla = undefined;
    });
  });

  const handlePrev = () => {
    embla?.scrollPrev();
  };

  const handleNext = () => {
    embla?.scrollNext();
  };

  const handleSelect = (index: number) => {
    embla?.scrollTo(index);
  };

  return (
    <Show
      when={props.slides.length > 0}
      fallback={
        <div class="hero-scrim-wrap">
          <div class="hero-scrim-v" />
          <div class="hero-scrim-h" />
          <div class="hero-content">
            <div class="hero-info">
              <div class="hero-badge">
                <img src="/icon.svg" alt="" />
                <span>MSflix</span>
              </div>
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
      <div class="hero-slider" role="region" aria-roledescription="carrossel" aria-label="Destaques">
        <div class="hero-slider__viewport" ref={(el) => setViewportEl(el)}>
          <div class="hero-slider__track">
            <For each={props.slides}>
              {(slide, index) => {
                const isActive = () => index() === selectedIndex();
                return (
                  <article
                    class="hero-slider__slide"
                    aria-roledescription="slide"
                    aria-label={`${index() + 1} de ${props.slides.length}: ${slide.title}`}
                    aria-hidden={!isActive()}
                  >
                    <Show when={slide.backdropUrl || slide.posterUrl}>
                      {(src) => (
                        <img
                          class="hero-bg"
                          src={src()}
                          alt={slide.title}
                          loading={index() === 0 ? "eager" : "lazy"}
                          decoding="async"
                        />
                      )}
                    </Show>
                    <div class="hero-scrim-v" />
                    <div class="hero-scrim-h" />

                    <div class="hero-content">
                      <div class="hero-info">
                        <div class="hero-badge">
                          <img src="/icon.svg" alt="" />
                          <span>{slide.mediaType === "tv" ? "Série em destaque" : "Filme em destaque"}</span>
                          <Show when={slide.imdbRating}>
                            <span class="hero-badge__rating">★ {slide.imdbRating}</span>
                          </Show>
                        </div>

                        <Show when={slide.logoUrl} fallback={<h1 class="hero-title">{slide.title}</h1>}>
                          {(logo) => <img class="hero-logo" src={logo()} alt={slide.title} />}
                        </Show>

                        <div class="hero-meta">
                          <span>{slide.mediaType === "tv" ? "Série" : "Filme"}</span>
                          <span class="hero-meta__sep">•</span>
                          <Show when={slide.genres.length > 0}>
                            <span>{slide.genres.slice(0, 2).join(" • ")}</span>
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
                            <InfoIcon size={20} />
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

        <Show when={props.slides.length > 1}>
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

          <div class="hero-slider__dots" role="tablist" aria-label="Selecionar destaque">
            <For each={props.slides}>
              {(slide, index) => (
                <button
                  type="button"
                  role="tab"
                  class="hero-slider__dot nav-item focusable"
                  classList={{ "is-active": index() === selectedIndex() }}
                  aria-selected={index() === selectedIndex()}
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
