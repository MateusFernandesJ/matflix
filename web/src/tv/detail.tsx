import { For, Show, createEffect, on, onCleanup, onMount } from "solid-js";
import type { TitleExtras, UnifiedEpisode, UnifiedTitle } from "../catalog";
import { CheckIcon, PlayIcon, PlusIcon } from "../icons";
import { TitleLogo, ratingLabel, sizedImage, titleKey } from "./parts";
import { focusElement } from "./remote";
import { TvCard } from "./screens";

export function TvDetail(props: {
  item: UnifiedTitle;
  extras: TitleExtras | null;
  token: string;
  inMyList: boolean;
  streamsLoading: boolean;
  streamMessage: string;
  selectedSeason: number;
  episodes: UnifiedEpisode[];
  episodesLoading: boolean;
  similar: UnifiedTitle[];
  isOriginal: (item: UnifiedTitle) => boolean;
  onWatch: () => void;
  onToggleList: () => void;
  onClose: () => void;
  onSelectSeason: (season: number) => void;
  onSelectEpisode: (episode: UnifiedEpisode) => void;
  onOpenSimilar: (item: UnifiedTitle) => void;
}) {
  let root!: HTMLDivElement;
  let watch!: HTMLButtonElement;
  const opener = document.activeElement as HTMLElement | null;

  onMount(() => focusElement(watch));
  onCleanup(() => window.setTimeout(() => opener?.isConnected && focusElement(opener), 0));
  createEffect(
    on(
      () => titleKey(props.item),
      () => {
        root.scrollTop = 0;
        focusElement(watch);
      },
      { defer: true },
    ),
  );

  const length = () => {
    const seasons = props.item.seasons.length;
    if (seasons) return `${seasons} ${seasons === 1 ? "temporada" : "temporadas"}`;
    return props.item.runtimeMinutes ? props.item.runtimeLabel : "";
  };
  const facts = () => [props.item.genres.slice(0, 2).join(", "), props.item.yearLabel, length()].filter(Boolean);

  return (
    <div class="tvd" ref={root} role="dialog" aria-label={props.item.title} data-lenis-prevent>
      <div class="tvd__hero">
        <Show when={sizedImage(props.item.backdropUrl || props.item.posterUrl, "w1280")}>
          {(src) => <img class="tv-fill" src={src()} alt="" />}
        </Show>
        <span class="tv-hero__shade" aria-hidden="true" />
        <div class="tv-hero__info">
          <TitleLogo item={props.item} token={props.token} class="tv-hero__logo" />
          <div class="tv-meta">
            <For each={facts()}>{(fact) => <span>{fact}</span>}</For>
            <Show when={props.extras?.certification}>
              <span class="tv-meta__rating">{ratingLabel(props.extras!.certification)}</span>
            </Show>
          </div>
          <p class="tv-synopsis">{props.item.overview}</p>
          <Show when={props.extras?.cast.length}>
            <p class="tvd__cast">Elenco: {props.extras!.cast.slice(0, 5).join(", ")}</p>
          </Show>
        </div>
        <div class="tv-actions" data-tv-row>
          <button type="button" class="tv-btn tv-btn--primary" ref={watch} data-tv-autofocus onClick={() => props.onWatch()}>
            <PlayIcon size={30} />
            <span>{props.streamsLoading ? "Carregando…" : "Assistir"}</span>
          </button>
          <button type="button" class="tv-btn" onClick={() => props.onToggleList()}>
            <Show when={props.inMyList} fallback={<PlusIcon size={24} />}>
              <CheckIcon size={24} />
            </Show>
            <span>Minha lista</span>
          </button>
          <button type="button" class="tv-btn" onClick={() => props.onClose()}>
            Voltar
          </button>
        </div>
        <p class="tvd__message" role="status">
          {props.streamMessage}
        </p>
      </div>

      <Show when={props.item.mediaType === "tv" && props.item.seasons.length > 0}>
        <section class="tv-shelf">
          <div class="tvd__seasons" data-tv-row data-tv-scroll>
            <For each={props.item.seasons}>
              {(season) => (
                <button
                  type="button"
                  class="tvd__season"
                  aria-current={season.seasonNumber === props.selectedSeason ? "page" : undefined}
                  onClick={() => props.onSelectSeason(season.seasonNumber)}
                >
                  {season.name}
                </button>
              )}
            </For>
          </div>
          <Show when={!props.episodesLoading} fallback={<p class="tv-loading" role="status">Carregando episódios…</p>}>
            <div class="tv-row" data-tv-row data-tv-scroll>
              <For each={props.episodes}>
                {(episode) => (
                  <button type="button" class="tvd__episode" onClick={() => props.onSelectEpisode(episode)}>
                    <span class="tvd__thumb">
                      <Show when={episode.thumbnailUrl}>
                        {(src) => <img class="tv-fill" src={src()} alt="" loading="lazy" />}
                      </Show>
                    </span>
                    <span class="tvd__episode-name">
                      {episode.episodeNumber}. {episode.name}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={props.similar.length > 0}>
        <section class="tv-shelf">
          <div class="tv-head">
            <h2 class="tv-head__title">Títulos parecidos</h2>
          </div>
          <div class="tv-row" data-tv-row data-tv-scroll>
            <For each={props.similar}>
              {(item) => <TvCard item={item} token={props.token} original={props.isOriginal(item)} onOpen={props.onOpenSimilar} />}
            </For>
          </div>
        </section>
      </Show>
    </div>
  );
}
