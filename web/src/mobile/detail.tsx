import { For, Show, createSignal } from "solid-js";
import type { Stream } from "../api";
import type { TitleExtras, UnifiedEpisode, UnifiedTitle } from "../catalog";
import { ageColor, ageTextColor } from "../cards";
import { Sheet } from "./mine";
import "./mobile.css";

const Icon = (props: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={props.d} /></svg>;
const PLAY = "M7 4l13 8-13 8z";

export default function MobileDetail(props: {
  item: UnifiedTitle;
  extras: TitleExtras | null;
  topRank: number | null;
  inList: boolean;
  liked: boolean;
  muted: boolean;
  videoReady: boolean;
  setVideoEl: (el: HTMLVideoElement) => void;
  onVideoReady: () => void;
  onVideoError: () => void;
  onClose: () => void;
  onWatch: () => void;
  onDownload: () => Promise<string>;
  onToggleList: () => void;
  onToggleLike: () => void;
  onToggleMute: () => void;
  streamsLoading: boolean;
  streamMessage: string;
  streams: Stream[];
  onOpenStream: (stream: Stream) => void;
  selectedSeason: number;
  episodes: UnifiedEpisode[];
  episodesLoading: boolean;
  onSelectSeason: (season: number) => void;
  onSelectEpisode: (episode: UnifiedEpisode) => void;
  similar: UnifiedTitle[];
  onOpenSimilar: (item: UnifiedTitle) => void;
}) {
  const [tab, setTab] = createSignal<"episodes" | "similar" | "trailers">("episodes");
  const [picking, setPicking] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const [shared, setShared] = createSignal("");
  const [downloading, setDownloading] = createSignal(false);
  let root!: HTMLDivElement;

  const series = () => props.item.mediaType === "tv";
  const active = () => (!series() ? "similar" : tab());
  const art = () => props.extras?.titledBackdrop || props.item.backdropUrl || props.item.posterUrl;
  const kind = () => (props.item.isAnime ? "Anime" : series() ? "Série" : "Filme");
  const length = () => {
    const n = props.item.seasons.length;
    return series() ? n && `${n} ${n === 1 ? "temporada" : "temporadas"}` : props.item.runtimeMinutes ? props.item.runtimeLabel : "";
  };
  const cast = () => props.extras?.cast ?? [];
  const share = async () => {
    const data = { title: props.item.title, url: window.location.href };
    try {
      if (navigator.share) await navigator.share(data);
      else {
        await navigator.clipboard.writeText(data.url);
        setShared("Link copiado.");
      }
    } catch {
      // Compartilhamento cancelado.
    }
  };
  const download = async () => {
    if (downloading()) return;
    setDownloading(true);
    setShared("");
    try {
      setShared(await props.onDownload());
    } catch (error) {
      setShared(error instanceof Error ? error.message : "Não foi possível iniciar o download.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div ref={root} class="m-page m-detail" role="dialog" aria-modal="true" aria-label={props.item.title} data-lenis-prevent>
      <header class="m-video">
        <Show when={art()}>{(src) => <img src={src()} alt="" />}</Show>
        <video ref={props.setVideoEl} classList={{ "is-ready": props.videoReady }} muted loop playsinline preload="metadata"
          onLoadedData={() => props.onVideoReady()} onCanPlay={() => props.onVideoReady()} onError={() => props.onVideoError()} />
        <button type="button" class="m-round m-video__close" aria-label="Fechar" onClick={() => props.onClose()}><Icon d="M6 6l12 12M18 6L6 18" /></button>
        <Show when={props.extras?.trailerKey}>
          <button type="button" class="m-round m-video__mute" aria-label={props.muted ? "Ativar som" : "Silenciar"} onClick={() => props.onToggleMute()}>
            <Icon d={props.muted ? "M4 9v6h4l5 4V5L8 9zM17 9l5 6M22 9l-5 6" : "M4 9v6h4l5 4V5L8 9zM17 8c3 3 3 5 0 8"} />
          </button>
        </Show>
      </header>

      <div class="m-info">
        <p class="m-kind"><img src="/favicon.svg" alt="MS" width="18" height="18" />{kind()}</p>
        <h1>{props.item.title}</h1>
        <p class="m-meta">
          <span>{props.item.year}</span>
          <Show when={props.extras?.certification}>
            {(cert) => <b style={{ background: ageColor(cert()), color: ageTextColor(cert()) }}>{cert()}</b>}
          </Show>
          <span>{length()}</span>
          <Show when={props.topRank}>{(rank) => <span class="m-rank"><span class="m-top10">TOP<b>10</b></span>#{rank()} hoje</span>}</Show>
        </p>
        <button type="button" class="m-btn m-btn--play" onClick={() => props.onWatch()}><Icon d={PLAY} />Assistir</button>
        <Show when={!series()}>
          <button type="button" class="m-btn m-btn--download" disabled={downloading()} onClick={() => void download()}>
            <Icon d="M12 3v12M7 10l5 5 5-5M5 21h14" />{downloading() ? "Baixando" : "Baixar"}
          </button>
        </Show>

        <Show when={props.streamsLoading}><p class="m-note" role="status">Procurando fontes</p></Show>
        <Show when={props.streamMessage}><p class="m-note" role="status">{props.streamMessage}</p></Show>
        <For each={props.streams}>
          {(stream) => (
            <button type="button" class="m-btn m-stream" onClick={() => props.onOpenStream(stream)}>{stream.quality || "Original"} {stream.file_name}</button>
          )}
        </For>

        <p>{props.item.overview}</p>
        <Show when={cast().length}>
          <p class="m-credit">Elenco: {(expanded() ? cast() : cast().slice(0, 3)).join(", ")}
            <Show when={cast().length > 3}><button type="button" onClick={() => setExpanded(!expanded())}>{expanded() ? " menos" : " mais"}</button></Show>
          </p>
        </Show>
        <Show when={props.extras?.directors.length}><p class="m-credit">{series() ? "Criação" : "Direção"}: {props.extras!.directors.join(", ")}</p></Show>
        <Show when={!series() && props.extras?.writers.length}><p class="m-credit">Roteiro: {props.extras!.writers.join(", ")}</p></Show>

        <div class="m-icons">
          <button type="button" aria-pressed={props.inList} onClick={() => props.onToggleList()}><Icon d={props.inList ? "M4 12l5 5L20 6" : "M12 4v16M4 12h16"} />Minha lista</button>
          <button type="button" aria-pressed={props.liked} onClick={() => props.onToggleLike()}><Icon d="M7 11v9h10l3-9h-6l1-6-2-2-5 8zM3 11h4v9H3z" />Avaliar</button>
          <button type="button" onClick={() => void share()}><Icon d="M3 11l18-8-8 18-2-8z" />Compartilhar</button>
        </div>
        <p class="m-credit" role="status">{shared()}</p>
      </div>

      <div class="m-tabbar" role="tablist" aria-label="Seções do título">
        <Show when={series()}><button type="button" role="tab" aria-selected={active() === "episodes"} onClick={() => setTab("episodes")}>Episódios</button></Show>
        <button type="button" role="tab" aria-selected={active() === "similar"} onClick={() => setTab("similar")}>Semelhantes</button>
        <Show when={props.extras?.trailerKey}><button type="button" role="tab" aria-selected={active() === "trailers"} onClick={() => setTab("trailers")}>Trailers e mais</button></Show>
      </div>

      <Show when={active() === "episodes"}>
        <Show when={props.item.seasons.length > 1}>
          <button type="button" class="m-chip m-season" aria-haspopup="dialog" onClick={() => setPicking(true)}>Temporada {props.selectedSeason} ▾</button>
        </Show>
        <Show when={!props.episodesLoading} fallback={<p class="m-note" role="status">Carregando episódios</p>}>
          <For each={props.episodes} fallback={<p class="m-note">Nenhum episódio nesta temporada.</p>}>
            {(ep) => (
              <article class="m-ep">
                <button type="button" onClick={() => props.onSelectEpisode(ep)} aria-label={`Assistir episódio ${ep.episodeNumber}: ${ep.name}`}>
                  <span class="m-thumb"><Show when={ep.thumbnailUrl || props.item.backdropUrl}>{(src) => <img src={src()} alt="" loading="lazy" />}</Show><Icon d={PLAY} /></span>
                  <span><strong>{ep.episodeNumber}. {ep.name}</strong><Show when={ep.runtimeMinutes}><small>{ep.runtimeMinutes}m</small></Show></span>
                </button>
                <p>{ep.overview}</p>
              </article>
            )}
          </For>
        </Show>
      </Show>
      <Show when={active() === "similar"}>
        <div class="m-grid">
          <For each={props.similar}>
            {(other) => (
              <button type="button" class="m-card" aria-label={other.title} onClick={() => { root.scrollTo(0, 0); setTab("episodes"); props.onOpenSimilar(other); }}>
                <Show when={other.posterUrl || other.backdropUrl} fallback={<span>{other.title}</span>}><img src={(other.posterUrl || other.backdropUrl)!} alt="" loading="lazy" /></Show>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={active() === "trailers"}>
        <button type="button" class="m-trailer" onClick={() => { root.scrollTo({ top: 0, behavior: "smooth" }); if (props.muted) props.onToggleMute(); }}>
          <Show when={art()}>{(src) => <img src={src()} alt="" />}</Show>Ver trailer com som
        </button>
      </Show>

      <Show when={picking()}>
        <Sheet label="Selecionar temporada" onClose={() => setPicking(false)}>
          <For each={props.item.seasons}>
            {(season) => (
              <button type="button" class="m-option" aria-pressed={season.seasonNumber === props.selectedSeason}
                onClick={() => { setPicking(false); props.onSelectSeason(season.seasonNumber); }}>
                <Icon d={season.seasonNumber === props.selectedSeason ? "M4 12l5 5L20 6" : ""} />{season.name || `Temporada ${season.seasonNumber}`}
              </button>
            )}
          </For>
        </Sheet>
      </Show>
    </div>
  );
}
