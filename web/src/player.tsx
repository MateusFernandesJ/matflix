import { For, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import type { Stream, SubtitleTrack, SubtitlesResponse } from "./api";
import { api, fetchSubtitleVtt, streamUrl, type Settings } from "./api";

type Props = { settings: Settings; stream: Stream; onClose: () => void };

const resumeKey = (stream: Stream) => `fenix-sps:resume:${stream.file_name}`;
const format = (seconds: number) => {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
};

export function Player(props: Props) {
  let video!: HTMLVideoElement;
  const [playing, setPlaying] = createSignal(false);
  const [current, setCurrent] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [buffered, setBuffered] = createSignal(0);
  const [volume, setVolume] = createSignal(1);
  const [message, setMessage] = createSignal("");
  const [showControls, setShowControls] = createSignal(true);

  const [subtitles, setSubtitles] = createSignal<SubtitleTrack[]>([]);
  const [selectedSubId, setSelectedSubId] = createSignal<string>("off");
  const [loadedVtts, setLoadedVtts] = createSignal<Record<string, string>>({});
  const [subStatus, setSubStatus] = createSignal("");
  const [subLoading, setSubLoading] = createSignal(false);

  let retries = 0;
  let subController: AbortController | undefined;

  const revokeLoadedVtts = (urls: Record<string, string>) => {
    for (const url of Object.values(urls)) {
      URL.revokeObjectURL(url);
    }
  };

  const loadedTrackEntries = createMemo(() => {
    const map = loadedVtts();
    return subtitles()
      .filter((track) => Boolean(map[track.id]))
      .map((track) => ({ track, blobUrl: map[track.id] }));
  });

  const activeTrack = createMemo(() => {
    const id = selectedSubId();
    if (id === "off") return undefined;
    return subtitles().find((t) => t.id === id);
  });

  const syncTextTracks = () => {
    if (!video?.textTracks) return;
    const chosen = activeTrack();
    for (let i = 0; i < video.textTracks.length; i += 1) {
      const tt = video.textTracks[i];
      const matches = Boolean(
        chosen && tt.label === chosen.display && tt.language === chosen.language,
      );
      tt.mode = matches ? "showing" : "disabled";
    }
  };

  const activateSubtitle = async (id: string, signal?: AbortSignal) => {
    if (id === "off") {
      setSelectedSubId("off");
      setSubStatus(subtitles().length ? "Legenda desativada." : "");
      syncTextTracks();
      return;
    }

    const track = subtitles().find((t) => t.id === id);
    if (!track) return;

    if (loadedVtts()[id]) {
      setSelectedSubId(id);
      setSubStatus(`Legenda: ${track.label}.`);
      queueMicrotask(syncTextTracks);
      return;
    }

    setSubLoading(true);
    try {
      const vttText = await fetchSubtitleVtt(props.settings, track.vtt_url, signal);
      if (signal?.aborted) return;
      const blobUrl = URL.createObjectURL(new Blob([vttText], { type: "text/vtt;charset=utf-8" }));
      setLoadedVtts((prev) => ({ ...prev, [id]: blobUrl }));
      setSelectedSubId(id);
      setSubStatus(`Legenda: ${track.label}.`);
      queueMicrotask(syncTextTracks);
    } catch {
      if (!signal?.aborted) {
        setSelectedSubId("off");
        setSubStatus("Legenda indisponível (reprodução continua normal).");
        syncTextTracks();
      }
    } finally {
      if (!signal?.aborted) setSubLoading(false);
    }
  };

  const updateBuffer = () => {
    if (!video.buffered.length || !video.duration) return;
    setBuffered((video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
  };
  const save = () => sessionStorage.setItem(resumeKey(props.stream), String(video.currentTime));
  const retry = () => {
    const position = video.currentTime;
    retries += 1;
    setMessage(`Conexão interrompida. Tentativa ${retries}/3.`);
    video.load();
    const resume = () => {
      video.currentTime = position;
      syncTextTracks();
      video.play().catch(() => undefined);
      video.removeEventListener("loadedmetadata", resume);
    };
    video.addEventListener("loadedmetadata", resume);
  };
  const toggle = () =>
    video.paused
      ? video.play().catch(() => setMessage("O navegador bloqueou reprodução automática."))
      : video.pause();

  createEffect(() => {
    const stream = props.stream;
    retries = 0;
    subController?.abort();
    subController = new AbortController();
    const signal = subController.signal;

    revokeLoadedVtts(untrack(loadedVtts));
    setLoadedVtts({});
    setSubtitles([]);
    setSelectedSubId("off");
    setSubLoading(false);

    const source = streamUrl(props.settings, stream);
    video.src = source;
    video.load();

    if (!stream.subtitles_url) {
      setSubStatus("");
      return;
    }

    setSubStatus("Buscando legendas...");
    void (async () => {
      try {
        const res = await api<SubtitlesResponse>(props.settings, stream.subtitles_url!, signal);
        if (signal.aborted) return;
        setSubtitles(res.subtitles);
        if (!res.subtitles.length) {
          setSubStatus(
            res.status === "disabled"
              ? ""
              : res.status === "unavailable"
                ? "Legendas temporariamente indisponíveis."
                : "Sem legendas disponíveis.",
          );
          return;
        }
        const preferred = res.subtitles.find((t) => t.default);
        if (preferred) {
          await activateSubtitle(preferred.id, signal);
        } else {
          setSubStatus(`${res.subtitles.length} legenda(s) disponíveis.`);
        }
      } catch {
        if (!signal.aborted) {
          setSubtitles([]);
          setSubStatus("Legendas indisponíveis (reprodução normal).");
        }
      }
    })();
  });

  createEffect(() => {
    selectedSubId();
    loadedTrackEntries();
    queueMicrotask(syncTextTracks);
  });

  onMount(() => {
    const tracks = video?.textTracks;
    if (!tracks?.addEventListener) return;
    const onTrackChange = () => {
      for (let i = 0; i < tracks.length; i += 1) {
        const tt = tracks[i];
        if (tt.mode === "showing") {
          const match = subtitles().find(
            (s) => s.display === tt.label && s.language === tt.language,
          );
          if (match && match.id !== selectedSubId()) {
            setSelectedSubId(match.id);
            setSubStatus(`Legenda: ${match.label}.`);
          }
          return;
        }
      }
    };
    tracks.addEventListener("change", onTrackChange);
    onCleanup(() => tracks.removeEventListener("change", onTrackChange));
  });

  onCleanup(() => {
    subController?.abort();
    revokeLoadedVtts(untrack(loadedVtts));
    save();
    video.pause();
    video.removeAttribute("src");
    video.load();
  });

  const handleShellClick = (event: MouseEvent) => {
    if ((event.target as HTMLElement).closest(".video-shell__toggle")) return;
    setShowControls((prev) => !prev);
  };

  return <section class={`player${showControls() ? "" : " player--controls-hidden"}`} aria-label="Player de vídeo">
    <div class="player__head"><div><p>Reproduzindo</p><h2>{props.stream.title}</h2></div><button type="button" class="button button--quiet" onClick={props.onClose}>Fechar</button></div>
    <div class="video-shell" onClick={handleShellClick}>
      <video
        ref={video}
        controls
        preload="metadata"
        playsinline
        onPlay={() => setPlaying(true)}
        onPause={() => { setPlaying(false); save(); }}
        onTimeUpdate={() => setCurrent(video.currentTime)}
        onLoadedMetadata={() => {
          setDuration(video.duration);
          const saved = Number(sessionStorage.getItem(resumeKey(props.stream)));
          if (saved > 0 && saved < video.duration - 10) {
            video.currentTime = saved;
            setMessage(`Retomado em ${format(saved)}.`);
          }
          syncTextTracks();
        }}
        onProgress={updateBuffer}
        onError={() => retries < 3 ? retry() : setMessage("Falha de rede persistente. Use Tentar novamente.")}
      >
        <For each={loadedTrackEntries()}>
          {(entry) => (
            <track
              kind="subtitles"
              srclang={entry.track.language}
              label={entry.track.display}
              src={entry.blobUrl}
              default={entry.track.id === selectedSubId()}
              onLoad={syncTextTracks}
            />
          )}
        </For>
      </video>
      <button type="button" class="video-shell__toggle" onClick={toggle}>{playing() ? "Pausar" : "Reproduzir"}</button>
    </div>
    <div class="timeline"><div class="timeline__buffer" style={{ width: `${buffered()}%` }} /><input aria-label="Buscar no vídeo" type="range" min="0" max={duration() || 1} value={current()} onInput={(event) => { video.currentTime = Number(event.currentTarget.value); setCurrent(video.currentTime); }} /></div>
    <div class="player__controls">
      <button type="button" class="button button--primary" onClick={toggle}>{playing() ? "Pausar" : "Reproduzir"}</button>
      <span>{format(current())} / {format(duration())}</span>
      <label class="player__subs">
        <span>Legenda</span>
        <select
          aria-label="Idioma da legenda"
          disabled={subtitles().length === 0 || subLoading()}
          value={selectedSubId()}
          onChange={(event) => void activateSubtitle(event.currentTarget.value, subController?.signal)}
        >
          <option value="off">
            {subtitles().length ? "Desativada" : subStatus() || "Sem legendas"}
          </option>
          <For each={subtitles()}>
            {(track) => <option value={track.id}>{track.display}</option>}
          </For>
        </select>
      </label>
      <label class="player__volume">Volume<input aria-label="Volume" type="range" min="0" max="1" step="0.05" value={volume()} onInput={(event) => { const value = Number(event.currentTarget.value); video.volume = value; setVolume(value); }} /></label>
      <button type="button" class="button button--quiet" onClick={retry}>Tentar novamente</button>
    </div>
    <p class="status" role="status" aria-live="polite">{message() || subStatus() || "Qualidade original. Busca e retomada usam HTTP Range."}</p>
  </section>;
}
