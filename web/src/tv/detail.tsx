import { For, Show, createEffect, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { videoUrl, type TitleExtras, type UnifiedEpisode, type UnifiedTitle, type WatchEntry } from "../catalog";
import { BackArrowIcon, CheckIcon, ChevronDownIcon, EpisodesIcon, HeartIcon, PlayIcon, PlusIcon, ThumbDownIcon, ThumbUpIcon, TrailerIcon } from "./icons";
import { RatingPill, TitleLogo, sizedImage, titleKey } from "./parts";
import { focusElement, pushTvBack } from "./remote";
import { TvCard } from "./screens";

type Mode = "info" | "episodes" | "more";
type Reaction = "dislike" | "like" | "love";

const REACTIONS_KEY = "msflix:tv-reactions";
const REACTIONS = [
  { id: "dislike", label: "Não gostei", icon: ThumbDownIcon },
  { id: "like", label: "Gostei", icon: ThumbUpIcon },
  { id: "love", label: "Amei", icon: HeartIcon },
] as const;

function readReactions(): Record<string, Reaction> {
  try {
    return JSON.parse(localStorage.getItem(REACTIONS_KEY) || "{}") as Record<string, Reaction>;
  } catch {
    return {};
  }
}

const canResume = (entry: WatchEntry | undefined) => Boolean(entry && (entry.positionSeconds ?? 0) > 5 && entry.progress < 0.95);

const remainingLabel = (entry: WatchEntry) => {
  const minutes = Math.ceil(((entry.durationSeconds ?? 0) - (entry.positionSeconds ?? 0)) / 60);
  return minutes > 0 ? `${minutes} min restantes` : "Em andamento";
};

const airDate = (value: string | undefined) => {
  if (!value) return "";
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  const text = date.toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" });
  return date.getTime() > Date.now() ? `Estreia ${text}` : text;
};

export function TvDetail(props: {
  item: UnifiedTitle;
  extras: TitleExtras | null;
  token: string;
  navbar: JSX.Element;
  watched: WatchEntry | undefined;
  inMyList: boolean;
  streamsLoading: boolean;
  streamMessage: string;
  selectedSeason: number;
  selectedEpisode: UnifiedEpisode | null;
  episodes: UnifiedEpisode[];
  episodesLoading: boolean;
  similar: UnifiedTitle[];
  isOriginal: (item: UnifiedTitle) => boolean;
  onWatch: () => void;
  onToggleList: () => void;
  onSelectSeason: (season: number) => void;
  onPlayEpisode: (episode: UnifiedEpisode, resume: boolean) => void;
  onOpenSimilar: (item: UnifiedTitle) => void;
}) {
  let root!: HTMLDivElement;
  const opener = document.activeElement as HTMLElement | null;
  const [mode, setMode] = createSignal<Mode>("info");
  const [reactions, setReactions] = createSignal(readReactions());
  const [focused, setFocused] = createSignal<number | null>(null);
  const [seasonMenu, setSeasonMenu] = createSignal(false);
  const [trailer, setTrailer] = createSignal(false);
  const [paused, setPaused] = createSignal(false);
  let returnTo = "[data-tv-autofocus]";

  /** Focaliza o primeiro seletor que existir, na ordem de preferência dada. */
  const focusOn = (...selectors: string[]) =>
    window.setTimeout(() => {
      const target = selectors.map((selector) => root.querySelector<HTMLElement>(selector)).find(Boolean);
      focusElement(target);
    }, 0);
  const isSeries = () => props.item.mediaType === "tv" && props.item.seasons.length > 0;

  onMount(() => focusOn("[data-tv-autofocus]"));
  onCleanup(() => window.setTimeout(() => opener?.isConnected && focusElement(opener), 0));
  createEffect(
    on(
      () => titleKey(props.item),
      () => {
        setMode("info");
        setTrailer(false);
        setSeasonMenu(false);
        setFocused(null);
        focusOn("[data-tv-autofocus]");
      },
      { defer: true },
    ),
  );

  const open = (next: Mode, from: string) => {
    returnTo = from;
    setMode(next);
    if (next === "episodes") focusOn(".tvd__episode[aria-current]", ".tvd__episode", ".tvd__back");
    else focusOn("[data-tv-autofocus]", ".tvd__back");
  };
  const backToInfo = () => {
    setMode("info");
    focusOn(returnTo);
  };
  const closeSeasonMenu = () => {
    setSeasonMenu(false);
    focusOn(".tvd__season-btn");
  };
  const closeTrailer = () => {
    setTrailer(false);
    focusOn(".tvd__trailer-btn");
  };

  // Cada camada aberta consome um "voltar", da mais interna para a mais externa.
  createEffect(() => {
    if (mode() !== "info") onCleanup(pushTvBack(backToInfo));
  });
  createEffect(() => {
    if (seasonMenu()) onCleanup(pushTvBack(closeSeasonMenu));
  });
  createEffect(() => {
    if (trailer()) onCleanup(pushTvBack(closeTrailer));
  });

  const react = (value: Reaction) => {
    const next = { ...reactions() };
    if (next[titleKey(props.item)] === value) delete next[titleKey(props.item)];
    else next[titleKey(props.item)] = value;
    setReactions(next);
    try {
      localStorage.setItem(REACTIONS_KEY, JSON.stringify(next));
    } catch {
      // Sem armazenamento: a avaliação vale só para esta sessão.
    }
  };

  const facts = () => {
    const seasons = props.item.seasons.length;
    const length = seasons
      ? `${seasons} ${seasons === 1 ? "Temporada" : "Temporadas"}`
      : props.item.runtimeMinutes
        ? props.item.runtimeLabel
        : "";
    return [props.item.year, props.item.genres[0], length].filter(Boolean);
  };

  const isSaved = (episode: UnifiedEpisode) =>
    props.watched?.season === episode.seasonNumber && props.watched?.episode === episode.episodeNumber;
  const current = () => {
    const number = focused() ?? props.selectedEpisode?.episodeNumber;
    return props.episodes.find((episode) => episode.episodeNumber === number) ?? props.episodes[0];
  };
  const status = (episode: UnifiedEpisode) => {
    const entry = props.watched;
    if (entry && isSaved(episode)) {
      if (entry.progress >= 0.95) return { text: "Concluído", done: true };
      return { text: canResume(entry) ? remainingLabel(entry) : "Em andamento", done: false };
    }
    if (entry?.season === episode.seasonNumber && entry.episode === episode.episodeNumber - 1 && entry.progress >= 0.95)
      return { text: "A seguir", done: false };
    return { text: airDate(episode.airDate), done: false };
  };
  const episodeHeading = () => {
    const name = current()?.name ?? "";
    return !name || /^epis[óo]dio\b/i.test(name) ? name : `Episódio ${name}`;
  };
  const seasonName = () =>
    props.item.seasons.find((season) => season.seasonNumber === props.selectedSeason)?.name ?? `Temporada ${props.selectedSeason}`;
  const play = (episode: UnifiedEpisode) => props.onPlayEpisode(episode, isSaved(episode) && canResume(props.watched));

  return (
    <div class="tvd" ref={root} role="dialog" aria-label={props.item.title} data-lenis-prevent>
      <Show when={sizedImage(props.item.backdropUrl || props.item.posterUrl, "w1280")}>
        {(src) => <img class="tvd__backdrop" classList={{ "is-ambient": mode() !== "info" }} src={src()} alt="" />}
      </Show>
      <span class="tvd__scrim" aria-hidden="true" />
      {props.navbar}

      <Show when={mode() === "info"}>
        <section class="tvd__view tvd__info" aria-label="Informações do título">
          <TitleLogo item={props.item} token={props.token} class="tvd__logo" />
          <div class="tvd__facts">
            <For each={facts()}>{(fact) => <span>{fact}</span>}</For>
          </div>
          <div class="tvd__advisory">
            <Show when={props.extras}>{(extras) => <RatingPill cert={extras().certification} />}</Show>
            <Show when={props.extras?.contentWarnings?.length}>
              <span>{props.extras!.contentWarnings!.join(", ")}</span>
            </Show>
          </div>
          <Show when={props.extras?.tagline}>
            <p class="tvd__tagline">{props.extras!.tagline}</p>
          </Show>
          <p class="tv-synopsis">{props.item.overview}</p>

          <div class="tvd__reactions" data-tv-row data-tv-first role="group" aria-label="Avaliar título">
            <For each={REACTIONS}>
              {(reaction) => (
                <button
                  type="button"
                  class="tvd__round"
                  aria-label={reaction.label}
                  aria-pressed={reactions()[titleKey(props.item)] === reaction.id}
                  onClick={() => react(reaction.id)}
                >
                  <reaction.icon />
                </button>
              )}
            </For>
            <button
              type="button"
              class="tvd__round tvd__mylist"
              aria-label="Minha lista"
              aria-pressed={props.inMyList}
              onClick={() => props.onToggleList()}
            >
              <Show when={props.inMyList} fallback={<PlusIcon />}>
                <CheckIcon />
              </Show>
            </button>
          </div>

          <div class="tvd__actions">
            <div data-tv-row>
              <button type="button" class="tvd__action tvd__action--primary" data-tv-autofocus onClick={() => props.onWatch()}>
                <PlayIcon />
                <span>{props.streamsLoading ? "Carregando…" : canResume(props.watched) ? "Retomar" : "Assistir"}</span>
              </button>
            </div>
            <div data-tv-row>
              <button type="button" class="tvd__action tvd__more-btn" onClick={() => open("more", ".tvd__more-btn")}>
                <TrailerIcon />
                <span>Trailers e Mais</span>
              </button>
            </div>
            <Show when={isSeries()}>
              <div data-tv-row>
                <button type="button" class="tvd__action tvd__episodes-btn" onClick={() => open("episodes", ".tvd__episodes-btn")}>
                  <EpisodesIcon />
                  <span>Episódios</span>
                </button>
              </div>
            </Show>
          </div>
          <p class="tvd__message" role="status">
            {props.streamMessage}
          </p>
        </section>
      </Show>

      <Show when={mode() === "episodes"}>
        <section class="tvd__view tvd__eps" aria-label="Episódios">
          <div data-tv-row>
            <button type="button" class="tvd__back" onClick={backToInfo}>
              <BackArrowIcon />
              <span>VOLTAR</span>
            </button>
          </div>
          <div class="tvd__spotlight">
            <div class="tvd__spotlight-info">
              <TitleLogo item={props.item} token={props.token} class="tvd__logo tvd__logo--small" />
              <h2 class="tvd__episode-title">{episodeHeading()}</h2>
              <p class="tv-synopsis tvd__episode-overview">{current()?.overview}</p>
              <div data-tv-row>
                <button type="button" class="tvd__resume" disabled={!current()} onClick={() => current() && play(current()!)}>
                  <PlayIcon />
                  <span>
                    {props.streamsLoading ? "Carregando…" : current() && isSaved(current()!) && canResume(props.watched) ? "Retomar" : "Assistir"}
                  </span>
                </button>
              </div>
              <p class="tvd__message" role="status">
                {props.streamMessage}
              </p>
            </div>
            <div class="tvd__still">
              <Show when={current()?.thumbnailUrl} keyed>
                {(src) => <img class="tv-fill tvd__still-img" src={src} alt="" />}
              </Show>
              <Show when={current() && isSaved(current()!) && canResume(props.watched)}>
                <span class="tvd__remaining">{remainingLabel(props.watched!)}</span>
              </Show>
            </div>
          </div>

          <div class="tv-head">
            <h3 class="tv-head__title">Episódios da temporada</h3>
            <div class="tvd__season-picker">
              <div data-tv-row>
                <button
                  type="button"
                  class="tvd__season-btn"
                  aria-haspopup="listbox"
                  aria-expanded={seasonMenu()}
                  onClick={() => {
                    if (seasonMenu()) return closeSeasonMenu();
                    setSeasonMenu(true);
                    focusOn(".tvd-menu [aria-selected='true']", ".tvd-menu button");
                  }}
                >
                  <span>{seasonName()}</span>
                  <ChevronDownIcon />
                </button>
              </div>
              <Show when={seasonMenu()}>
                <div class="tvd-menu" role="listbox" aria-label="Selecionar temporada">
                  <For each={props.item.seasons}>
                    {(season) => (
                      <button
                        type="button"
                        role="option"
                        aria-selected={season.seasonNumber === props.selectedSeason}
                        onClick={() => {
                          setFocused(null);
                          props.onSelectSeason(season.seasonNumber);
                          closeSeasonMenu();
                        }}
                      >
                        {season.name}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>

          <Show when={!props.episodesLoading} fallback={<p class="tv-loading" role="status">Carregando episódios…</p>}>
            <div class="tv-row tvd__strip" data-tv-row data-tv-scroll>
              <For each={props.episodes}>
                {(episode) => (
                  <button
                    type="button"
                    class="tvd__episode"
                    aria-current={current()?.episodeNumber === episode.episodeNumber ? "page" : undefined}
                    onFocus={() => setFocused(episode.episodeNumber)}
                    onClick={() => play(episode)}
                  >
                    <span class="tvd__thumb">
                      <Show when={episode.thumbnailUrl}>
                        {(src) => <img class="tv-fill" src={src()} alt="" loading="lazy" decoding="async" />}
                      </Show>
                      <span class="tvd__play-badge" aria-hidden="true">
                        <PlayIcon />
                      </span>
                    </span>
                    <span class="tvd__episode-line">
                      <span class="tvd__episode-name">
                        {episode.episodeNumber}. {episode.name}
                      </span>
                      <Show when={episode.runtimeMinutes}>
                        <span class="tvd__duration">{episode.runtimeMinutes} min</span>
                      </Show>
                    </span>
                    <span class="tvd__status" classList={{ "is-done": status(episode).done }}>
                      {status(episode).text}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={mode() === "more"}>
        <section class="tvd__view tvd__extra" aria-label="Trailers e mais">
          <div data-tv-row>
            <button type="button" class="tvd__back" onClick={backToInfo}>
              <BackArrowIcon />
              <span>VOLTAR</span>
            </button>
          </div>
          <div class="tvd__extra-body">
            <TitleLogo item={props.item} token={props.token} class="tvd__logo tvd__logo--small" />
            <Show when={props.extras?.cast.length}>
              <p class="tvd__cast">Elenco: {props.extras!.cast.slice(0, 6).join(", ")}</p>
            </Show>
            <Show when={props.extras?.trailerKey} fallback={<p class="tvd__cast">Nenhum trailer disponível para este título.</p>}>
              <div data-tv-row>
                <button
                  type="button"
                  class="tvd__resume tvd__trailer-btn"
                  data-tv-autofocus
                  onClick={() => {
                    setPaused(false);
                    setTrailer(true);
                    focusOn(".tvd-trailer button");
                  }}
                >
                  <TrailerIcon />
                  <span>Assistir trailer</span>
                </button>
              </div>
            </Show>
          </div>
          <Show when={props.similar.length > 0}>
            <div class="tv-head">
              <h3 class="tv-head__title">Títulos parecidos</h3>
            </div>
            <div class="tv-row" data-tv-row data-tv-scroll>
              <For each={props.similar}>
                {(item) => <TvCard item={item} token={props.token} original={props.isOriginal(item)} onOpen={props.onOpenSimilar} />}
              </For>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={trailer() && props.extras?.trailerKey}>
        {(key) => {
          let video!: HTMLVideoElement;
          return (
            <div class="tvd-trailer">
              <video
                ref={video}
                src={videoUrl(key())}
                autoplay
                playsinline
                onPlay={() => setPaused(false)}
                onPause={() => setPaused(true)}
                onEnded={closeTrailer}
              />
              <div class="tvd-trailer__bar" data-tv-row>
                <button type="button" class="tv-btn" onClick={() => (video.paused ? void video.play() : video.pause())}>
                  {paused() ? "Continuar" : "Pausar"}
                </button>
                <button type="button" class="tv-btn" onClick={closeTrailer}>
                  Fechar trailer
                </button>
              </div>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
