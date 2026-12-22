import Hls, {
  LoadStats,
  XhrLoader,
  type FragmentLoaderConstructor,
  type FragmentLoaderContext,
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
  type LoaderStats,
} from "hls.js";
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
import {
  DEFAULT_SEGMENT_DURATION,
  planHybridPlayback,
  resolveHlsFragmentSource,
  type CacheAvailability,
  type PlaybackPlan,
} from "./cache-logic";
import {
  CACHE_LOOKUP_TIMEOUT_MS,
  buildFillWindow,
  cacheRequestPrefix,
  debugCache,
  fetchCacheAvailability,
  isCacheEnabled,
  requestCacheFill,
  resolveCacheMediaUrl,
  type CacheContext,
} from "./cache-client";

type Props = {
  settings: Settings;
  stream: Stream;
  malId?: number | null;
  episode?: number | null;
  cacheContext?: CacheContext;
  onClose: () => void;
};

type FragmentStrategyPlan = Extract<PlaybackPlan, { mode: "hls-fragments" }>;

const resumeKey = (stream: Stream) => `fenix-sps:resume:${stream.file_name}`;
const FILL_REQUEST_TIMEOUT_MS = 8000;
const FILL_RETRY_INTERVAL_MS = 15000;
const format = (seconds: number) => {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
};

/**
 * Fragment loader used only in the HLS hybrid strategy.
 * Cached fragments load from the cache URL with auth headers via `xhrSetup`.
 * Any cache error/timeout immediately retries that same fragment from origin
 * (with hls.js buffering/currentTime intact), so the handoff has no visible reset.
 */
function createHybridFragmentLoader(plan: PlaybackPlan, settings: Settings): FragmentLoaderConstructor {
  const cachePrefix = cacheRequestPrefix(settings);

  class HybridFragmentLoader implements Loader<FragmentLoaderContext> {
    context: FragmentLoaderContext | null = null;
    stats: LoaderStats = new LoadStats();
    private hlsConfig: HlsConfig;
    private inner: Loader<LoaderContext> | null = null;

    constructor(config: HlsConfig) {
      this.hlsConfig = config;
    }

    private loadInner(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>,
    ): void {
      const inner = new XhrLoader(this.hlsConfig);
      this.inner = inner;
      this.stats = inner.stats;
      this.context = context as FragmentLoaderContext;
      inner.load(context, config, callbacks);
    }

    load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ): void {
      const cached = resolveHlsFragmentSource(plan, context.frag.start);
      const cacheUrl = cached?.url ? resolveCacheMediaUrl(settings, cached.url) : "";
      if (cacheUrl && cacheUrl !== context.url && cacheUrl.startsWith(cachePrefix)) {
        let fellBack = false;
        const fallback = () => {
          if (fellBack) return;
          fellBack = true;
          this.loadInner(context, config, callbacks as unknown as LoaderCallbacks<LoaderContext>);
        };
        const fastConfig: LoaderConfiguration = {
          ...config,
          maxRetry: 0,
          loadPolicy: {
            ...config.loadPolicy,
            maxTimeToFirstByteMs: Math.min(config.loadPolicy.maxTimeToFirstByteMs || 2000, 2000),
            maxLoadTimeMs: Math.min(config.loadPolicy.maxLoadTimeMs || 6000, 6000),
            errorRetry: null,
            timeoutRetry: null,
          },
        };
        const cacheContext: LoaderContext = { ...context, url: cacheUrl };
        this.loadInner(cacheContext, fastConfig, {
          ...callbacks,
          onError: fallback,
          onTimeout: fallback,
        } as unknown as LoaderCallbacks<LoaderContext>);
        return;
      }
      this.loadInner(context, config, callbacks as unknown as LoaderCallbacks<LoaderContext>);
    }

    abort(): void {
      this.inner?.abort();
    }

    destroy(): void {
      this.inner?.destroy();
      this.inner = null;
    }

    getCacheAge(): number | null {
      return this.inner?.getCacheAge ? this.inner.getCacheAge() : null;
    }

    getResponseHeader(name: string): string | null {
      return this.inner?.getResponseHeader ? this.inner.getResponseHeader(name) : null;
    }
  }

  return HybridFragmentLoader;
}

export function Player(props: Props) {
  let video!: HTMLVideoElement;
  let hls: Hls | undefined;
  let retries = 0;
  let generation = 0;
  let activeAbort: AbortController | undefined;
  let fillAbort: AbortController | undefined;
  let lookupTimer: number | undefined;
  let fillTimer: number | undefined;
  let pendingResume = 0;
  let pendingExplicitResume = false;
  let pendingAutoPlay = false;
  let metadataReady = false;
  let cacheMode: "origin" | "hybrid" = "origin";
  let originSource = "";
  let originUseHls = false;
  let currentIsHls = false;
  let lastFillAt = 0;
  let lastFillWindowEnd = 0;
  let subController: AbortController | undefined;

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
  const [cacheStatus, setCacheStatus] = createSignal<"off" | "checking" | "origin" | "hit" | "fallback">("off");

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
  const cacheLabel = createMemo(() => {
    switch (cacheStatus()) {
      case "checking":
        return "cache: consultando";
      case "hit":
        return "cache: ativo";
      case "fallback":
        return "cache: origem";
      default:
        return "";
    }
  });

  const updateBuffer = () => {
    if (!video.buffered.length || !video.duration) return;
    setBuffered((video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
  };
  const savedTime = () => {
    try {
      const value = Number(sessionStorage.getItem(resumeKey(props.stream)));
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  };
  const save = () => {
    try {
      sessionStorage.setItem(resumeKey(props.stream), String(video.currentTime));
    } catch {
      // sessionStorage can be unavailable in private mode; resume is optional.
    }
  };
  const destroyHls = () => {
    if (hls) {
      hls.destroy();
      hls = undefined;
    }
  };
  const clearLookupTimer = () => {
    if (lookupTimer !== undefined) {
      window.clearTimeout(lookupTimer);
      lookupTimer = undefined;
    }
  };
  const clearFillTimer = () => {
    if (fillTimer !== undefined) {
      window.clearTimeout(fillTimer);
      fillTimer = undefined;
    }
  };
  const abortPending = () => {
    activeAbort?.abort();
    activeAbort = undefined;
    fillAbort?.abort();
    fillAbort = undefined;
  };

  const hlsConfig = (plan?: FragmentStrategyPlan): Partial<HlsConfig> => {
    const cachePrefix = cacheRequestPrefix(props.settings);
    const auth = props.settings.apiKey ? `Bearer ${props.settings.apiKey}` : "";
    const config: Partial<HlsConfig> = {
      enableWorker: true,
      xhrSetup: (xhr: XMLHttpRequest, url: string) => {
        // Only cache endpoint requests receive identity headers; origin requests stay untouched.
        if (!cachePrefix || !url.startsWith(cachePrefix)) return;
        if (xhr.readyState === 0) xhr.open("GET", url, true);
        if (auth) xhr.setRequestHeader("Authorization", auth);
        xhr.setRequestHeader("ngrok-skip-browser-warning", "true");
      },
    };
    if (plan) config.fLoader = createHybridFragmentLoader(plan, props.settings);
    return config;
  };

  const attachSourceNow = (
    source: string,
    useHls: boolean,
    options: {
      hybrid?: boolean;
      plan?: FragmentStrategyPlan;
      resumeAt?: number;
      autoplay?: boolean;
    } = {},
  ) => {
    destroyHls();
    cacheMode = options.hybrid ? "hybrid" : "origin";
    currentIsHls = useHls;
    metadataReady = false;
    if (options.resumeAt !== undefined) {
      pendingResume = Math.max(0, options.resumeAt);
      pendingExplicitResume = true;
    }
    if (options.autoplay) pendingAutoPlay = true;
    if (useHls && Hls.isSupported()) {
      const instance = new Hls(hlsConfig(options.plan));
      hls = instance;
      instance.on(Hls.Events.ERROR, (_event, data) => handleHlsError(instance, data));
      instance.loadSource(source);
      instance.attachMedia(video);
    } else {
      video.src = source;
      video.load();
    }
  };

  const attachOrigin = (resumeAt?: number, autoplay = false) => {
    attachSourceNow(originSource, originUseHls, { resumeAt, autoplay });
  };

  const switchToOrigin = (text: string, incrementRetry: boolean) => {
    const position = metadataReady ? video.currentTime : pendingResume > 0 ? pendingResume : savedTime();
    const shouldPlay = !video.paused || playing() || pendingAutoPlay || incrementRetry;
    destroyHls();
    if (incrementRetry) retries += 1;
    cacheMode = "origin";
    setCacheStatus("fallback");
    debugCache("fallback", "origin");
    setMessage(text);
    attachOrigin(position, shouldPlay);
  };

  const handleHlsError = (instance: Hls, data: { fatal: boolean; type: string }) => {
    if (!data.fatal) {
      if (cacheMode === "hybrid" && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        switchToOrigin("Cache indisponível. Retomando na origem.", false);
      }
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      instance.recoverMediaError();
      return;
    }
    if (cacheMode === "hybrid") {
      switchToOrigin("Cache indisponível. Retomando na origem.", false);
      return;
    }
    if (retries < 3) {
      switchToOrigin(`Conexão interrompida. Tentativa ${retries + 1}/3.`, true);
    } else {
      setMessage("Falha de rede persistente. Use Tentar novamente.");
    }
  };

  const requestFill = (gen: number, stream: Stream, fromTime: number, useHls: boolean) => {
    if (gen !== generation || !isCacheEnabled() || !props.settings.apiBase) return;
    const fillPlan = buildFillWindow(fromTime);
    lastFillAt = Date.now();
    lastFillWindowEnd = fillPlan.fromSegment + fillPlan.segments.length;
    fillAbort?.abort();
    const controller = new AbortController();
    fillAbort = controller;
    clearFillTimer();
    const timeoutId = window.setTimeout(() => controller.abort(), FILL_REQUEST_TIMEOUT_MS);
    fillTimer = timeoutId;
    debugCache("fill", "requested");
    const context = props.cacheContext;
    requestCacheFill(props.settings, stream, context, {
      fromTime,
      duration: duration() > 0 ? duration() : undefined,
      isHls: useHls,
      signal: controller.signal,
    })
      .then((ok) => {
        if (gen === generation) debugCache("fill", ok ? "accepted" : "failed");
      })
      .catch(() => undefined)
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (fillTimer === timeoutId) fillTimer = undefined;
      });
  };

  const startPlayback = async () => {
    const gen = generation;
    abortPending();
    clearLookupTimer();
    clearFillTimer();
    destroyHls();
    const stream = props.stream;
    const source = streamUrl(props.settings, stream);
    const useHls = isHlsStream(stream) || /\.m3u8(\?|$)/i.test(source);
    originSource = source;
    originUseHls = useHls;
    currentIsHls = useHls;
    cacheMode = "origin";
    pendingResume = 0;
    pendingExplicitResume = false;
    pendingAutoPlay = false;
    metadataReady = false;
    lastFillAt = 0;
    lastFillWindowEnd = 0;
    video.pause();
    video.removeAttribute("src");
    video.load();
    const resumeTime = savedTime();

    if (!isCacheEnabled() || !props.settings.apiBase) {
      setCacheStatus("off");
      attachOrigin();
      return;
    }

    const context = props.cacheContext;
    setCacheStatus("checking");
    const controller = new AbortController();
    activeAbort = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), CACHE_LOOKUP_TIMEOUT_MS);
    lookupTimer = timeoutId;
    let availability: CacheAvailability | null = null;
    try {
      availability = await fetchCacheAvailability(props.settings, stream, context, {
        resumeTime,
        isHls: useHls,
        signal: controller.signal,
      });
    } catch {
      availability = null;
    }
    window.clearTimeout(timeoutId);
    if (lookupTimer === timeoutId) lookupTimer = undefined;
    if (gen !== generation) return;
    if (activeAbort === controller) activeAbort = undefined;

    if (!availability) {
      const timedOut = controller.signal.aborted;
      setCacheStatus(timedOut ? "fallback" : "origin");
      debugCache("lookup", timedOut ? "timeout" : "unavailable");
      attachOrigin();
      requestFill(gen, stream, resumeTime, useHls);
      return;
    }

    const plan = planHybridPlayback(availability, {
      isHls: useHls,
      resumeTime,
      segmentDuration: availability.segmentDuration || DEFAULT_SEGMENT_DURATION,
      allowHlsFragments: Hls.isSupported(),
    });

    if (plan.mode === "hls-fragments") {
      setCacheStatus("hit");
      debugCache("lookup", "hit");
      attachSourceNow(source, useHls, { hybrid: true, plan });
      requestFill(gen, stream, plan.boundaryTime ?? resumeTime, useHls);
      return;
    }

    if (plan.mode === "hybrid-url") {
      const hybridUrl = resolveCacheMediaUrl(props.settings, plan.hybridUrl);
      if (hybridUrl) {
        setCacheStatus("hit");
        debugCache("lookup", "hit");
        attachSourceNow(hybridUrl, useHls, { hybrid: true, resumeAt: resumeTime });
        requestFill(gen, stream, plan.boundaryTime ?? resumeTime, useHls);
        return;
      }
    }

    setCacheStatus("origin");
    debugCache("lookup", plan.mode === "origin" ? plan.reason : "miss");
    attachOrigin();
    requestFill(gen, stream, resumeTime, useHls);
  };

  const handleTimeUpdate = () => {
    setCurrent(video.currentTime);
    if (!isCacheEnabled() || !props.settings.apiBase || lastFillWindowEnd <= 0) return;
    if (Date.now() - lastFillAt < FILL_RETRY_INTERVAL_MS) return;
    const segmentIndex = Math.floor(video.currentTime / DEFAULT_SEGMENT_DURATION);
    if (segmentIndex >= lastFillWindowEnd - 1) {
      requestFill(generation, props.stream, video.currentTime, currentIsHls);
    }
  };

  const retry = () => {
    retries = 1;
    switchToOrigin("Conexão interrompida. Tentativa 1/3.", false);
  };
  const toggle = () => (video.paused ? video.play().catch(() => setMessage("O navegador bloqueou reprodução automática.")) : video.pause());

  const skipOpening = () => {
    const skip = skipTimes();
    if (!skip || skip.introEnd == null) return;
    const target = skip.introEnd;
    video.currentTime = target;
    setCurrent(target);
    setMessage("Abertura pulada.");
  };

  const handleLoadedMetadata = () => {
    metadataReady = true;
    setDuration(video.duration);
    const explicitResume = pendingExplicitResume;
    const saved = explicitResume ? pendingResume : savedTime();
    const autoPlay = pendingAutoPlay;
    pendingResume = 0;
    pendingExplicitResume = false;
    pendingAutoPlay = false;
    const margin = explicitResume ? 0.5 : 10;
    if (saved > 0 && Number.isFinite(video.duration) && saved < video.duration - margin) {
      video.currentTime = saved;
      if (saved > 0.5) setMessage(`Retomado em ${format(saved)}.`);
    }
    if (autoPlay) video.play().catch(() => undefined);
    syncTextTracks();
  };

  const handleError = () => {
    if (hls) return;
    if (cacheMode === "hybrid") {
      switchToOrigin("Cache indisponível. Retomando na origem.", false);
      return;
    }
    if (retries < 3) {
      switchToOrigin(`Conexão interrompida. Tentativa ${retries + 1}/3.`, true);
    } else {
      setMessage("Falha de rede persistente. Use Tentar novamente.");
    }
  };

  createEffect(() => {
    const stream = props.stream;
    // Track settings and stream changes; `source` is read in startPlayback.
    streamUrl(props.settings, stream);
    // Track cache context (media/session identity) changes as well.
    const context = props.cacheContext;
    if (context) {
      void context.mediaType;
      void context.id;
      void context.season;
      void context.episode;
    }
    generation += 1;
    retries = 0;
    setCurrent(0);
    setBuffered(0);
    setDuration(0);
    setMessage("");
    setCacheStatus("off");
    setSkipTimes(normalizeSkipTimes(stream.skipTimes as SkipTimesLike));

    subController?.abort();
    subController = new AbortController();
    const signal = subController.signal;
    revokeLoadedVtts(untrack(loadedVtts));
    setLoadedVtts({});
    setWyzieSubs([]);
    setSelectedSubId("off");
    setSubLoading(false);

    void startPlayback();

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
  });

  // Fallback: fetch AniSkip when the backend did not attach skipTimes.
  createEffect(() => {
    const stream = props.stream;
    if (stream.skipTimes) return;
    const malId = props.malId;
    const episode = props.episode;
    if (!malId || !episode || malId <= 0 || episode <= 0) return;
    let cancelled = false;
    fetchSkipTimes(props.settings, malId, episode)
      .then((value) => {
        if (!cancelled && value) setSkipTimes(value);
      })
      .catch(() => undefined);
    onCleanup(() => {
      cancelled = true;
    });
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
    generation += 1;
    abortPending();
    clearLookupTimer();
    clearFillTimer();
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
          <p>
            Reproduzindo{props.stream.provider ? ` · ${props.stream.provider}` : ""}
            {cacheLabel() ? ` · ${cacheLabel()}` : ""}
          </p>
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
          onTimeUpdate={handleTimeUpdate}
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
