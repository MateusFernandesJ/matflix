import Hls from "hls.js";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import {
  api,
  fetchSkipTimes,
  fetchSubtitleVtt,
  streamUrl,
  subtitleUrl,
  type Settings,
  type SkipTimes,
  type Stream,
  type SubtitleTrack,
  type SubtitlesResponse,
} from "./api";
import {
  isHlsStream,
  normalizeSkipTimes,
  shouldShowSkip,
  sortSubtitles,
  type SkipTimesLike,
} from "./anime-logic";

type Props = {
  settings: Settings;
  stream: Stream;
  malId?: number | null;
  episode?: number | null;
  onClose: () => void;
};

const resumeKey = (stream: Stream) => `fenix-sps:resume:${stream.file_name}`;
const format = (seconds: number) => {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
};

export function Player(props: Props) {
  let video!: HTMLVideoElement;
  let hls: Hls | undefined;
  const [playing, setPlaying] = createSignal(false);
  const [current, setCurrent] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [buffered, setBuffered] = createSignal(0);
  const [volume, setVolume] = createSignal(1);
  const [message, setMessage] = createSignal("");
  const [showControls, setShowControls] = createSignal(true);

  const [wyzieSubs, setWyzieSubs] = createSignal<SubtitleTrack[]>([]);
  const [selectedSubId, setSelectedSubId] = createSignal<string>("off");
  const [loadedVtts, setLoadedVtts] = createSignal<Record<string, string>>({});
  const [subStatus, setSubStatus] = createSignal("");
  const [subLoading, setSubLoading] = createSignal(false);

  const [skipTimes, setSkipTimes] = createSignal<SkipTimes | null>(null);

  let retries = 0;
  let subController: AbortController | undefined;

  const revokeLoadedVtts = (urls: Record<string, string>) => {
    for (const url of Object.values(urls)) {
      URL.revokeObjectURL(url);
    }
  };

  const loadedTrackEntries = createMemo(() => {
    const map = loadedVtts();
    return wyzieSubs()
      .filter((track) => Boolean(map[track.id]))
      .map((track) => ({ track, blobUrl: map[track.id] }));
  });

  const activeTrack = createMemo(() => {
    const id = selectedSubId();
    if (id === "off") return undefined;
    return wyzieSubs().find((t) => t.id === id);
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
      setSubStatus(wyzieSubs().length ? "Legenda desativada." : "");
      syncTextTracks();
      return;
    }

    const track = wyzieSubs().find((t) => t.id === id);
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

  const animeSubs = createMemo(() => sortSubtitles(props.stream.subtitles ?? []));
  const showSkip = createMemo(() => shouldShowSkip(skipTimes(), current()));

  const updateBuffer = () => {
    if (!video.buffered.length || !video.duration) return;
    setBuffered((video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
  };
  const save = () => sessionStorage.setItem(resumeKey(props.stream), String(video.currentTime));
  const destroyHls = () => {
    if (hls) {
      hls.destroy();
      hls = undefined;
    }
  };
  const attachSource = () => {
    destroyHls();
    const source = streamUrl(props.settings, props.stream);
    const useHls = isHlsStream(props.stream) || /\.m3u8(\?|$)/i.test(source);
    if (useHls && Hls.isSupported()) {
      const instance = new Hls({ enableWorker: true });
      hls = instance;
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          instance.recoverMediaError();
          return;
        }
        if (retries < 3) {
          retry();
        } else {
          setMessage("Falha de rede persistente. Use Tentar novamente.");
        }
      });
      instance.loadSource(source);
      instance.attachMedia(video);
    } else {
      video.src = source;
      video.load();
    }
  };
  const retry = () => {
    const position = video.currentTime;
    retries += 1;
    setMessage(`Conexão interrompida. Tentativa ${retries}/3.`);
    attachSource();
    const resume = () => {
      if (position > 0) video.currentTime = position;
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

  const skipOpening = () => {
    const skip = skipTimes();
    if (!skip || skip.introEnd == null) return;
    const target = skip.introEnd;
    video.currentTime = target;
    setCurrent(target);
    setMessage("Abertura pulada.");
  };

  const handleLoadedMetadata = () => {
    setDuration(video.duration);
    const saved = Number(sessionStorage.getItem(resumeKey(props.stream)));
    if (saved > 0 && saved < video.duration - 10) {
      video.currentTime = saved;
      setMessage(`Retomado em ${format(saved)}.`);
    }
    syncTextTracks();
  };

  const handleError = () => {
    if (hls) return;
    if (retries < 3) retry();
    else setMessage("Falha de rede persistente. Use Tentar novamente.");
  };

  createEffect(() => {
    const stream = props.stream;
    retries = 0;
    subController?.abort();
    subController = new AbortController();
    const signal = subController.signal;

    revokeLoadedVtts(untrack(loadedVtts));
    setLoadedVtts({});
    setWyzieSubs([]);
    setSelectedSubId("off");
    setSubLoading(false);
    setCurrent(0);
    setBuffered(0);
    setDuration(0);
    setSkipTimes(normalizeSkipTimes(stream.skipTimes as SkipTimesLike));

    attachSource();

    if (stream.subtitles_url) {
      setSubStatus("Buscando legendas...");
      void (async () => {
        try {
          const res = await api<SubtitlesResponse>(props.settings, stream.subtitles_url!, signal);
          if (signal.aborted) return;
          setWyzieSubs(res.subtitles);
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
            setWyzieSubs([]);
            setSubStatus("Legendas indisponíveis (reprodução normal).");
          }
        }
      })();
    } else {
      setSubStatus("");
    }

    if (!stream.skipTimes) {
      const malId = props.malId;
      const episode = props.episode;
      if (malId && episode && malId > 0 && episode > 0) {
        let cancelled = false;
        fetchSkipTimes(props.settings, malId, episode)
          .then((value) => {
            if (!cancelled && value) setSkipTimes(value);
          })
          .catch(() => undefined);
        onCleanup(() => {
          cancelled = true;
        });
      }
    }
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
          const match = wyzieSubs().find(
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

  const handleShellClick = (event: MouseEvent) => {
    if ((event.target as HTMLElement).closest(".video-shell__toggle, .skip-intro")) return;
    setShowControls((prev) => !prev);
  };

  onCleanup(() => {
    destroyHls();
    subController?.abort();
    revokeLoadedVtts(untrack(loadedVtts));
    save();
    video.pause();
    video.removeAttribute("src");
    video.load();
  });

  return (
    <section class={`player${showControls() ? "" : " player--controls-hidden"}`} aria-label="Player de vídeo">
      <div class="player__head">
        <div>
          <p>Reproduzindo{props.stream.provider ? ` · ${props.stream.provider}` : ""}</p>
          <h2>{props.stream.title}</h2>
        </div>
        <button type="button" class="button button--quiet" onClick={props.onClose}>
          Fechar
        </button>
      </div>
      <div class="video-shell" onClick={handleShellClick}>
        <video
          ref={video}
          controls
          preload="metadata"
          playsinline
          crossorigin="anonymous"
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            save();
          }}
          onTimeUpdate={() => setCurrent(video.currentTime)}
          onLoadedMetadata={handleLoadedMetadata}
          onProgress={updateBuffer}
          onError={handleError}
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
          <Show when={animeSubs().length}>
            <For each={animeSubs()}>
              {(subtitle, index) => (
                <track
                  kind="subtitles"
                  src={subtitleUrl(props.settings, subtitle.url)}
                  srclang={subtitle.lang}
                  label={subtitle.label}
                  default={index() === 0}
                />
              )}
            </For>
          </Show>
        </video>
        <Show when={showSkip()}>
          <button
            type="button"
            class="skip-intro"
            onClick={(event) => {
              event.stopPropagation();
              skipOpening();
            }}
          >
            Pular Abertura
          </button>
        </Show>
        <button type="button" class="video-shell__toggle" onClick={toggle}>
          {playing() ? "Pausar" : "Reproduzir"}
        </button>
      </div>
      <div class="timeline">
        <div class="timeline__buffer" style={{ width: `${buffered()}%` }} />
        <input
          aria-label="Buscar no vídeo"
          type="range"
          min="0"
          max={duration() || 1}
          value={current()}
          onInput={(event) => {
            video.currentTime = Number(event.currentTarget.value);
            setCurrent(video.currentTime);
          }}
        />
      </div>
      <div class="player__controls">
        <button type="button" class="button button--primary" onClick={toggle}>
          {playing() ? "Pausar" : "Reproduzir"}
        </button>
        <span>
          {format(current())} / {format(duration())}
        </span>
        <label class="player__subs">
          <span>Legenda</span>
          <select
            aria-label="Idioma da legenda"
            disabled={wyzieSubs().length === 0 || subLoading()}
            value={selectedSubId()}
            onChange={(event) => void activateSubtitle(event.currentTarget.value, subController?.signal)}
          >
            <option value="off">
              {wyzieSubs().length ? "Desativada" : subStatus() || "Sem legendas"}
            </option>
            <For each={wyzieSubs()}>
              {(track) => <option value={track.id}>{track.display}</option>}
            </For>
          </select>
        </label>
        <label class="player__volume">
          Volume
          <input
            aria-label="Volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={volume()}
            onInput={(event) => {
              const value = Number(event.currentTarget.value);
              video.volume = value;
              setVolume(value);
            }}
          />
        </label>
        <button type="button" class="button button--quiet" onClick={retry}>
          Tentar novamente
        </button>
      </div>
      <p class="status" role="status" aria-live="polite">
        {message() || subStatus() || "Qualidade original. HLS, VTT e retomada usam o proxy local."}
      </p>
    </section>
  );
}
