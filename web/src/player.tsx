import type HlsType from "hls.js";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import {
  api,
  bytes,
  streamUrl,
  subtitleUrl,
  type Settings,
  type Stream,
  type SubtitleTrack,
  type SubtitlesResponse,
} from "./api";
import type { UnifiedEpisode, UnifiedSeason } from "./catalog";
import { SnowflakeLoader } from "./snowflake-loader";
import { tvMode } from "./tv/mode";
import "./styles/player-v2.css";
import { startWatchLoading, stopWatchLoading, watchLoadingPhase } from "./watch-loader";
import PlayerPanel from "./player-panels";
import {
  appendMediaFragmentStart,
  effectiveCacheLookupTimeoutMs,
  planStreamTransition,
  playbackUnitKey,
  sanitizeResumeSeconds,
  shouldPlayBrandIntro,
  type PlaybackStartMode,
  type PlaybackUnitIdentity,
} from "./playback-state";
import {
  CACHE_LOOKUP_TIMEOUT_MS,
  DEFAULT_CLIP_DURATION_SECONDS,
  buildResumeStorageKey,
  cacheTokenFor,
  debugCache,
  fetchCacheAvailability,
  isCacheEnabled,
  isHlsStream,
  requestCacheFill,
  selectPlaybackSource,
  selectPreferredStream,
  loadPreferredSource,
  streamKeyFor,
  type CacheContext,
} from "./cache-client";
import {
  ArrowBackIcon,
  AspectRatioIcon,
  CheckIcon,
  EpisodesIcon,
  Forward10Icon,
  FullscreenExitIcon,
  FullscreenIcon,
  LayersIcon,
  PauseIcon,
  PlayIcon,
  Replay10Icon,
  RetryIcon,
  SkipNextIcon,
  SpeedIcon,
  ClockIcon,
  SubtitlesIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons";

type PopoverId = "volume" | "next" | "episodes" | "subtitles" | "speed" | "quality" | null;

type Props = {
  settings: Settings;
  user?: string;
  stream: Stream;
  streams?: Stream[];
  isAnime?: boolean;
  title: string;
  subtitle?: string;
  posterUrl?: string | null;
  episodes?: UnifiedEpisode[];
  seasons?: UnifiedSeason[];
  loadEpisodes?: (season: number) => Promise<UnifiedEpisode[]>;
  currentEpisodeNumber?: number;
  seasonNumber?: number;
  malId?: number | null;
  cacheContext?: CacheContext;
  startMode?: PlaybackStartMode;
  resumePositionSeconds?: number | null;
  switchingEpisode?: boolean;
  onSelectStream?: (stream: Stream) => void;
  onAutoFallbackStream?: (stream: Stream) => void;
  onSelectEpisode?: (episode: UnifiedEpisode) => void;
  onProgress?: (ratio: number) => void;
  onExitSave?: (info: {
    positionSeconds: number;
    durationSeconds: number;
    progress: number;
    season: number;
    episode: number;
    stream: Stream;
  }) => void;
  onFilmFinished?: () => void;
  onClose: () => void;
  onGoHome?: () => void;
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5];
const BRAND_INTRO_SRC = "/msflix-intro.mp4";
const BRAND_INTRO_LOAD_TIMEOUT_MS = 3500;
const BRAND_INTRO_SAFETY_TIMEOUT_MS = 6500;
const BRAND_INTRO_HANDOFF_TIMEOUT_MS = 150;
const CONTENT_WAIT_FOR_INTRO_TIMEOUT_MS = 12000;
const CONTENT_LOADED_DATA_GRACE_MS = 1500;

type BrandIntroPhase = "idle" | "loading" | "playing" | "handoff" | "done";

const SUB_STYLE_KEY = "samflix:subtitle-style";
type SubtitleBackground = "rgba(0, 0, 0, 0.3)" | "transparent" | "rgba(0, 0, 0, 0.55)" | "rgba(0, 0, 0, 0.9)";
type SubtitleStyle = { size: number; height: number; color: string; background: SubtitleBackground; shadow: boolean; font?: string; bold?: boolean };
const DEFAULT_SUB_STYLE: SubtitleStyle = {
  size: 100,
  height: 28,
  color: "#ffffff",
  background: "transparent",
  shadow: false,
};
const SUB_COLORS = [
  { value: "#ffffff", name: "Branco" },
  { value: "#ffeb3b", name: "Amarelo" },
  { value: "#7dd3fc", name: "Azul claro" },
  { value: "#86efac", name: "Verde claro" },
  { value: "#f9a8d4", name: "Rosa" },
  { value: "#d4d4d4", name: "Cinza" },
];
const loadSubStyle = (): SubtitleStyle => {
  try {
    const raw = localStorage.getItem(SUB_STYLE_KEY);
    if (!raw) return DEFAULT_SUB_STYLE;
    const parsed = JSON.parse(raw) as Partial<SubtitleStyle>;
    const backgrounds: SubtitleBackground[] = ["transparent", "rgba(0, 0, 0, 0.3)", "rgba(0, 0, 0, 0.55)", "rgba(0, 0, 0, 0.9)"];
    const height = Number(parsed.height);
    return {
      size: [70, 85, 100, 130, 160].includes(Number(parsed.size)) ? Number(parsed.size) : DEFAULT_SUB_STYLE.size,
      height: Number.isFinite(height) ? Math.min(120, Math.max(0, height)) : DEFAULT_SUB_STYLE.height,
      color: /^#[0-9a-f]{6}$/i.test(String(parsed.color || "")) ? String(parsed.color) : DEFAULT_SUB_STYLE.color,
      background: backgrounds.includes(parsed.background as SubtitleBackground)
        ? (parsed.background as SubtitleBackground)
        : DEFAULT_SUB_STYLE.background,
      shadow: typeof parsed.shadow === "boolean" ? parsed.shadow : DEFAULT_SUB_STYLE.shadow,
      font: ["sans-serif", "serif", "monospace", "cursive"].includes(String(parsed.font)) ? parsed.font : "sans-serif",
      bold: parsed.bold === true,
    };
  } catch {
    return DEFAULT_SUB_STYLE;
  }
};

const subtitleLanguageLabel = (raw: string) => {
  const l = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!l) return "Legenda";
  if (l === "pt-br" || l === "pb" || l === "pt-pt-br" || l.includes("brasil") || (l.includes("portug") && l.includes("br")) || l.includes("brazilian")) {
    return "Português (Brasil)";
  }
  if (l === "pt" || l.startsWith("pt-") || l.includes("portug")) return "Português";
  if (l === "en" || l.startsWith("en-") || l.includes("english") || l.includes("ingl")) return "Inglês";
  if (l === "es" || l.startsWith("es-") || l.includes("spanish") || l.includes("espanh")) return "Espanhol";
  if (l === "de" || l.startsWith("de-") || l.includes("german") || l.includes("alem")) return "Alemão";
  if (l === "fr" || l.startsWith("fr-") || l.includes("french") || l.includes("franc")) return "Francês";
  return raw.trim();
};

const formatTime = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

type NativeTrack = { enabled?: boolean; mode?: TextTrackMode; language?: string; label?: string };

export function Player(props: Props) {
  let rootEl!: HTMLDivElement;
  let cueStyleEl!: HTMLStyleElement;
  let video!: HTMLVideoElement;
  let introVideo: HTMLVideoElement | undefined;
  let trackEl!: HTMLDivElement;
  let volTrackEl!: HTMLDivElement;
  let barPlayBtn!: HTMLButtonElement;
  let hlsInstance: HlsType | null = null;
  let attachSeq = 0;
  let playbackSeq = 0;
  let hideTimer: number | undefined;
  let endTransitionTimer: number | undefined;
  let retries = 0;
  let failedStreamKeys = new Set<string>();
  let pendingResume: number | null = null;
  let loadedStreamIdentity = "";
  let loadedUnit: PlaybackUnitIdentity | null = null;
  let loadedStreamRef: Stream | null = null;
  let isSourceResetting = false;
  let isScrubbing = false;
  let isVolDragging = false;
  let pinchStartDist = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchMoved = false;

  const [playing, setPlaying] = createSignal(false);
  const [buffering, setBuffering] = createSignal(true);
  const [current, setCurrent] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [buffered, setBuffered] = createSignal(0);
  const [volume, setVolume] = createSignal(1);
  const [muted, setMuted] = createSignal(false);
  const [speed, setSpeed] = createSignal(1);
  const [fullscreen, setFullscreen] = createSignal(false);
  const [controlsVisible, setControlsVisible] = createSignal(true);
  const [coverMode, setCoverMode] = createSignal(!tvMode());
  const [locked, setLocked] = createSignal(false);
  const [brightness, setBrightness] = createSignal(1);
  const touch = window.matchMedia("(pointer: coarse)").matches;
  let lastTap = { time: 0, side: 0 };
  const [unlockVisible, setUnlockVisible] = createSignal(false);
  const [flash, setFlash] = createSignal<{ delta: number } | null>(null);
  let unlockTimer: number | undefined;
  const peekUnlock = () => {
    window.clearTimeout(unlockTimer);
    setUnlockVisible(true);
    unlockTimer = window.setTimeout(() => setUnlockVisible(false), 1500);
  };
  onCleanup(() => window.clearTimeout(unlockTimer));
  const [openPopover, setOpenPopover] = createSignal<PopoverId>(null);
  const [errorMsg, setErrorMsg] = createSignal("");
  const [audioTracksList, setAudioTracksList] = createSignal<string[]>([]);
  const [subTracksList, setSubTracksList] = createSignal<string[]>([]);
  const [audioIndex, setAudioIndex] = createSignal(0);
  const [subIndex, setSubIndex] = createSignal(-1);
  const [skipOp, setSkipOp] = createSignal<{ startTime: number; endTime: number } | null>(null);
  const [wyzieSubs, setWyzieSubs] = createSignal<SubtitleTrack[]>([]);
  const [wyzieStatus, setWyzieStatus] = createSignal("");
  const [subConfigOpen, setSubConfigOpen] = createSignal(false);
  const [subStyle, setSubStyle] = createSignal<SubtitleStyle>(loadSubStyle());
  const [cacheStatus, setCacheStatus] = createSignal<"off" | "checking" | "origin" | "partial" | "hit">("off");
  const [endingSoon, setEndingSoon] = createSignal(false);
  const [endTransition, setEndTransition] = createSignal<"film" | "episode" | null>(null);
  let subsController: AbortController | undefined;
  let cacheLookupAbort: AbortController | undefined;
  let usingCacheSource = false;
  let cacheFailed = false;
  let lastExitFillKey = "";
  let lastExitFillAt = 0;
  let lastSaveAt = 0;
  let userPaused = false;
  let playIntent = 0;
  let isClosing = false;
  let introPlayedForUnit = "";
  let introRunSeq = 0;
  let introLoadTimer: number | undefined;
  let introSafetyTimer: number | undefined;
  let introHandoffTimer: number | undefined;
  let contentWaitTimer: number | undefined;
  let contentGraceTimer: number | undefined;
  let introPlayStarted = false;
  let introReady = false;
  let contentReadyForIntro = false;
  const [introPhase, setIntroPhase] = createSignal<BrandIntroPhase>("idle");
  const isIntroActive = () => introPhase() === "loading" || introPhase() === "playing";
  const showIntroOverlay = () => isIntroActive() || introPhase() === "handoff";

  const clearIntroTimers = () => {
    window.clearTimeout(introLoadTimer);
    window.clearTimeout(introSafetyTimer);
    window.clearTimeout(introHandoffTimer);
    window.clearTimeout(contentWaitTimer);
    window.clearTimeout(contentGraceTimer);
    introLoadTimer = undefined;
    introSafetyTimer = undefined;
    introHandoffTimer = undefined;
    contentWaitTimer = undefined;
    contentGraceTimer = undefined;
  };

  const completeIntroHandoff = () => {
    if (introPhase() !== "handoff") return;
    window.clearTimeout(introHandoffTimer);
    introHandoffTimer = undefined;
    setIntroPhase("done");
  };

  const releaseIntroVideo = () => {
    clearIntroTimers();
    const el = introVideo;
    introVideo = undefined;
    if (!el) return;
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      // ignore
    }
  };

  const finishIntro = (reason: "ended" | "error" | "timeout" | "abort") => {
    if (!isIntroActive()) return;
    introRunSeq += 1;
    introPlayStarted = false;
    introReady = false;
    contentReadyForIntro = false;
    releaseIntroVideo();
    if (reason === "abort" || isClosing) {
      setIntroPhase("done");
      stopWatchLoading();
      return;
    }
    const contentReady = Boolean(video && video.readyState >= 3);
    if (contentReady && video && !userPaused && !errorMsg()) {
      // Libera o decodificador da intro e mantém apenas um fundo preto leve por até 150 ms
      // até o vídeo principal pintar o primeiro frame (sem flash preto nem tela congelada).
      setIntroPhase("handoff");
      introHandoffTimer = window.setTimeout(completeIntroHandoff, BRAND_INTRO_HANDOFF_TIMEOUT_MS);
    } else {
      setIntroPhase("done");
    }
    stopWatchLoading();
    if (video && !userPaused) {
      video.volume = volume();
      video.muted = muted();
      video.playbackRate = speed();
      video.defaultPlaybackRate = speed();
      if (video.readyState < 3 && !errorMsg()) {
        setBuffering(true);
      }
      if (video.currentSrc || video.src || hlsInstance) {
        playVideo();
      } else if (introPhase() === "handoff") {
        completeIntroHandoff();
      }
    } else if (introPhase() === "handoff") {
      completeIntroHandoff();
    }
  };

  const tryStartIntroPlayback = () => {
    if (!isIntroActive() || !introReady || !contentReadyForIntro || introPlayStarted || isClosing || !introVideo) return;
    if (watchLoadingPhase() !== "off") return;
    const el = introVideo;
    const runSeq = introRunSeq;
    introPlayStarted = true;
    window.clearTimeout(introLoadTimer);
    introLoadTimer = undefined;
    setIntroPhase("playing");
    introSafetyTimer = window.setTimeout(() => {
      if (runSeq === introRunSeq) finishIntro("timeout");
    }, BRAND_INTRO_SAFETY_TIMEOUT_MS);
    el.muted = muted();
    el.volume = volume();
    try {
      el.currentTime = 0;
    } catch {
      // ignore
    }
    el.play().catch((err: unknown) => {
      if (runSeq !== introRunSeq || !isIntroActive() || isClosing) return;
      const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
      if (name === "NotAllowedError" && !el.muted) {
        el.muted = true;
        el.play().catch(() => {
          if (runSeq === introRunSeq && isIntroActive() && !isClosing) {
            finishIntro("error");
          }
        });
        return;
      }
      finishIntro("error");
    });
  };

  const tryReleaseWatchLoader = () => {
    if (introPhase() !== "loading" || isClosing) return;
    if (!contentReadyForIntro) return;
    // Se o filme já está pronto mas a intro ainda não terminou de baixar,
    // inicia o limite curto da intro para nunca prender o usuário no loading.
    if (!introReady) {
      if (introLoadTimer === undefined) {
        const runSeq = introRunSeq;
        introLoadTimer = window.setTimeout(() => {
          if (runSeq === introRunSeq) finishIntro("timeout");
        }, BRAND_INTRO_LOAD_TIMEOUT_MS);
      }
      return;
    }
    stopWatchLoading();
    if (watchLoadingPhase() === "off") {
      tryStartIntroPlayback();
    }
  };

  const markContentReadyForIntro = () => {
    if (introPhase() !== "loading" || contentReadyForIntro || isClosing) return;
    contentReadyForIntro = true;
    window.clearTimeout(contentWaitTimer);
    window.clearTimeout(contentGraceTimer);
    contentWaitTimer = undefined;
    contentGraceTimer = undefined;
    tryReleaseWatchLoader();
  };

  const checkContentReadyForIntro = () => {
    if (introPhase() !== "loading" || contentReadyForIntro || isClosing || !video) return;
    if (isSourceResetting || pendingResume !== null || video.seeking) return;
    if (video.readyState >= 3) {
      markContentReadyForIntro();
      return;
    }
    // Em alguns WebViews/iOS o vídeo pausado estaciona em readyState=2 mesmo com buffer inicial;
    // após uma pequena carência, libera o loading para não travar a reprodução.
    if (video.readyState === 2 && contentGraceTimer === undefined) {
      const runSeq = introRunSeq;
      contentGraceTimer = window.setTimeout(() => {
        contentGraceTimer = undefined;
        if (runSeq === introRunSeq && introPhase() === "loading" && !isClosing) {
          markContentReadyForIntro();
        }
      }, CONTENT_LOADED_DATA_GRACE_MS);
    }
  };

  const startBrandIntro = (unitKey: string) => {
    introPlayedForUnit = unitKey;
    introRunSeq += 1;
    const runSeq = introRunSeq;
    introPlayStarted = false;
    introReady = false;
    contentReadyForIntro = false;
    clearIntroTimers();
    startWatchLoading();
    setIntroPhase("loading");
    contentWaitTimer = window.setTimeout(() => {
      contentWaitTimer = undefined;
      if (runSeq === introRunSeq && introPhase() === "loading" && !isClosing) {
        markContentReadyForIntro();
      }
    }, CONTENT_WAIT_FOR_INTRO_TIMEOUT_MS);
  };

  createEffect(() => {
    if (watchLoadingPhase() === "off" && introPhase() === "loading" && introReady && contentReadyForIntro) {
      tryStartIntroPlayback();
    }
  });

  const alignHistoryTarget = () => {
    if (!rootEl) return;
    const target = document.querySelector('[aria-label="Abrir histórico"]') as HTMLElement | null;
    const fullscreenRoot = document.fullscreenElement === rootEl;
    if (!target && !fullscreenRoot) return;
    const rect = target?.getBoundingClientRect();
    const x = fullscreenRoot ? window.innerWidth - 104 : rect!.left + rect!.width / 2;
    const y = fullscreenRoot ? 40 : rect!.top + rect!.height / 2;
    rootEl.style.setProperty("--history-target-x", `${x}px`);
    rootEl.style.setProperty("--history-target-y", `${y}px`);
    rootEl.style.setProperty("--history-dx", `${x - window.innerWidth / 2}px`);
    rootEl.style.setProperty("--history-dy", `${y - window.innerHeight / 2}px`);
  };

  const allSubtitleTracks = createMemo(() => {
    const embedded = (props.stream.subtitles || []).map((t) => ({
      vtt_url: t.url,
      language: t.lang,
      display: t.label || t.lang,
    }));
    const wyzie = wyzieSubs().map((t) => ({
      vtt_url: t.vtt_url,
      language: t.language,
      display: t.display || t.label || t.language,
    }));
    const seen = new Set<string>();
    return [...embedded, ...wyzie].filter((t) => {
      if (!t.vtt_url || seen.has(t.vtt_url)) return false;
      seen.add(t.vtt_url);
      return true;
    });
  });

  const subtitleItems = createMemo(() => {
    const tracks = allSubtitleTracks();
    const totals = new Map<string, number>();
    for (const t of tracks) {
      const key = t.language.trim().toLowerCase();
      totals.set(key, (totals.get(key) || 0) + 1);
    }
    const seen = new Map<string, number>();
    return tracks.map((t) => {
      const key = t.language.trim().toLowerCase();
      const index = (seen.get(key) || 0) + 1;
      seen.set(key, index);
      const language = subtitleLanguageLabel(t.language);
      return {
        ...t,
        label: (totals.get(key) || 0) > 1 ? `${index} · ${language}` : language,
      };
    });
  });

  const cueCss = createMemo(() => {
    const s = subStyle();
    const shadow = s.shadow
      ? "0 1px 3px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)"
      : "none";
    return `video.cinema-player__video::cue { color: ${s.color} !important; background: ${s.background} !important; background-color: ${s.background} !important; font-size: ${s.size}% !important; text-shadow: ${shadow} !important; font-family: ${s.font || "sans-serif"} !important; font-weight: ${s.bold ? 700 : 400} !important; }\nvideo.cinema-player__video::-webkit-media-text-track-display { overflow: visible !important; transform: translateY(-${s.height}px) !important; }`;
  });

  createEffect(() => {
    const css = cueCss();
    if (cueStyleEl) cueStyleEl.textContent = css;
  });

  createEffect(() => {
    try {
      localStorage.setItem(SUB_STYLE_KEY, JSON.stringify(subStyle()));
    } catch {
      // Ignore storage failures
    }
  });

  const showSkipOp = createMemo(() => {
    const op = skipOp();
    const t = current();
    return Boolean(op && t >= op.startTime && t < op.endTime - 0.5);
  });

  const handleSkipOpening = () => {
    const op = skipOp();
    if (!op) return;
    seekTo(op.endTime);
  };

  const skipTimesFetchKey = createMemo(() => {
    const phase = introPhase();
    if (phase === "idle" || phase === "loading") return "";
    const malId = props.malId;
    const epNum = props.currentEpisodeNumber;
    return malId && epNum && malId > 0 && epNum > 0 ? `${malId}:${epNum}` : "";
  });

  createEffect(
    on(
      skipTimesFetchKey,
      (key) => {
        setSkipOp(null);
        if (!key) return;
        const [malIdStr, epNumStr] = key.split(":");
        const malId = Number(malIdStr);
        const epNum = Number(epNumStr);
        let cancelled = false;
        api<{ found: boolean; op?: { startTime: number; endTime: number } | null }>(
          props.settings,
          `/api/anime/skip-times/${malId}/${epNum}`,
        )
          .then((res) => {
            if (cancelled) return;
            if (res.found && res.op && res.op.endTime > res.op.startTime) {
              setSkipOp(res.op);
            }
          })
          .catch(() => undefined);
        onCleanup(() => {
          cancelled = true;
        });
      },
    ),
  );

  const nextEpisode = createMemo(() => {
    const eps = props.episodes || [];
    if (!eps.length || !props.currentEpisodeNumber) return null;
    const idx = eps.findIndex((e) => e.episodeNumber === props.currentEpisodeNumber);
    if (idx < 0 || idx + 1 >= eps.length) return null;
    return eps[idx + 1];
  });

  const hasEpisodeFlow = createMemo(() => (props.episodes?.length ?? 0) > 0);

  const maxDuration = () => {
    if (video && Number.isFinite(video.duration) && video.duration > 0) return video.duration;
    if (video && video.seekable && video.seekable.length > 0) {
      return video.seekable.end(video.seekable.length - 1);
    }
    return duration();
  };

  const progressRatio = createMemo(() => {
    const d = duration();
    if (!d || !Number.isFinite(d)) return 0;
    return Math.max(0, Math.min(1, current() / d));
  });

  const showChrome = createMemo(
    () => controlsVisible() || !playing() || Boolean(errorMsg()) || openPopover() !== null,
  );

  const scheduleHide = () => {
    window.clearTimeout(hideTimer);
    setControlsVisible(true);
    if (playing() && openPopover() === null && !errorMsg()) {
      hideTimer = window.setTimeout(() => setControlsVisible(false), 3200);
    }
  };

  const currentUnitIdentity = (): PlaybackUnitIdentity => ({
    mediaType: props.cacheContext?.mediaType ?? "movie",
    id: props.cacheContext?.id ?? 0,
    season: props.seasonNumber ?? props.cacheContext?.season ?? 0,
    episode: props.currentEpisodeNumber ?? props.cacheContext?.episode ?? 0,
  });

  const resumeKeyFor = (stream: Stream, unit: PlaybackUnitIdentity = currentUnitIdentity()) =>
    buildResumeStorageKey({
      user: props.user,
      mediaType: unit.mediaType,
      id: unit.id,
      season: unit.season,
      episode: unit.episode,
      streamId: streamKeyFor(stream),
    });

  const saveLocalPosition = () => {
    if (!video || !Number.isFinite(video.currentTime) || isSourceResetting || video.ended || isIntroActive()) return;
    const stream = loadedStreamRef ?? props.stream;
    const unit = loadedUnit ?? currentUnitIdentity();
    const t = video.currentTime;
    try {
      localStorage.setItem(resumeKeyFor(stream, unit), String(t));
    } catch {
      // Ignore storage quota errors
    }
    lastSaveAt = Date.now();
  };

  const clearSavedPosition = (stream: Stream, unit: PlaybackUnitIdentity) => {
    try {
      localStorage.removeItem(resumeKeyFor(stream, unit));
    } catch {
      // Ignore storage errors
    }
  };

  const triggerExitSaveAndFill = (sendCacheFill: boolean) => {
    if (isIntroActive()) return;
    const stream = loadedStreamRef ?? props.stream;
    const unit = loadedUnit ?? currentUnitIdentity();
    const pos = isSourceResetting
      ? 0
      : video && Number.isFinite(video.currentTime)
        ? video.currentTime
        : current();
    const dur = isSourceResetting ? 0 : maxDuration();
    if (Number.isFinite(pos) && pos >= 0 && !isSourceResetting) {
      if (video?.ended || (dur > 0 && pos >= dur - 5)) {
        clearSavedPosition(stream, unit);
      } else {
        try {
          localStorage.setItem(resumeKeyFor(stream, unit), String(pos));
        } catch {
          // Ignore storage quota errors
        }
      }
      lastSaveAt = Date.now();
      const progress = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
      props.onProgress?.(progress);
      props.onExitSave?.({
        positionSeconds: pos,
        durationSeconds: dur,
        progress,
        season: unit.season,
        episode: unit.episode,
        stream,
      });
    }
    if (
      !sendCacheFill ||
      isSourceResetting ||
      isHlsStream(stream) ||
      !isCacheEnabled() ||
      !cacheTokenFor(stream) ||
      !Number.isFinite(pos) ||
      pos < 1 ||
      !Number.isFinite(dur) ||
      dur <= 0
    ) {
      return;
    }
    const exitKey = `${stream.token}:${Math.round(pos)}`;
    const now = Date.now();
    if (exitKey === lastExitFillKey && now - lastExitFillAt < 2500) return;
    lastExitFillKey = exitKey;
    lastExitFillAt = now;
    void requestCacheFill(props.settings, stream, {
      positionSeconds: pos,
      durationSeconds: dur,
      clipDurationSeconds: DEFAULT_CLIP_DURATION_SECONDS,
    }).then((ok) => debugCache("exit_fill", ok ? "queued" : "unavailable"));
  };

  const updateBuffer = () => {
    if (!video || !video.buffered.length) {
      setBuffered(0);
      return;
    }
    const d = maxDuration();
    if (!d) {
      setBuffered(0);
      return;
    }
    let end = 0;
    const t = video.currentTime;
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= t + 0.5 && video.buffered.end(i) >= end) {
        end = video.buffered.end(i);
      }
    }
    if (end === 0) end = video.buffered.end(video.buffered.length - 1);
    setBuffered(Math.max(0, Math.min(1, end / d)));
  };

  const syncTracks = () => {
    if (!video) return;
    const aTracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<NativeTrack> }).audioTracks;
    if (aTracks && aTracks.length > 0) {
      const names: string[] = [];
      let active = 0;
      for (let i = 0; i < aTracks.length; i += 1) {
        const t = aTracks[i];
        names.push(t.label || t.language || `Faixa ${i + 1}`);
        if (t.enabled) active = i;
      }
      setAudioTracksList(names);
      setAudioIndex(active);
    } else {
      setAudioTracksList([]);
    }

    const tTracks = video.textTracks;
    if (tTracks && tTracks.length > 0) {
      const names: string[] = [];
      let active = -1;
      for (let i = 0; i < tTracks.length; i += 1) {
        const t = tTracks[i];
        names.push(t.label || t.language || `Legenda ${i + 1}`);
        if (t.mode === "showing") active = i;
      }
      setSubTracksList(names);
      setSubIndex(active);
    } else {
      setSubTracksList([]);
    }
  };

  const playVideo = () => {
    if (!video || userPaused || isIntroActive()) return;
    const intent = ++playIntent;
    video.play().catch(() => {
      if (intent !== playIntent || userPaused) return;
      setPlaying(false);
      setErrorMsg("Reprodução automática bloqueada. Pressione Play novamente.");
    });
  };

  const pauseVideo = () => {
    if (!video) return;
    userPaused = true;
    playIntent += 1;
    video.pause();
    setPlaying(false);
  };

  const resetPlaybackIntent = () => {
    userPaused = false;
    playIntent += 1;
  };

  // Abrir um painel pausa o filme; fechar retoma, se ele estava tocando.
  const panelKind = createMemo(() => {
    const p = openPopover();
    return p === "episodes" || p === "subtitles" || p === "speed" || p === "quality" ? p : null;
  });
  let resumeAfterPanel = false;
  createEffect(
    on(
      () => panelKind() !== null,
      (open) => {
        if (tvMode() || !video) return;
        if (open) {
          resumeAfterPanel = !video.paused;
          if (resumeAfterPanel) pauseVideo();
        } else if (resumeAfterPanel) {
          resumeAfterPanel = false;
          resetPlaybackIntent();
          playVideo();
        }
      },
      { defer: true },
    ),
  );

  const dragBrightness = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    const box = e.currentTarget.querySelector("span")!.getBoundingClientRect();
    setBrightness(0.3 + 0.7 * Math.min(1, Math.max(0, (box.bottom - e.clientY) / box.height)));
    scheduleHide();
  };
  createEffect(() => {
    if (errorMsg()) {
      stopWatchLoading();
      if (isIntroActive()) finishIntro("abort");
      else if (introPhase() === "handoff") completeIntroHandoff();
    }
  });
  onCleanup(() => {
    releaseIntroVideo();
    stopWatchLoading();
    if (document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => undefined);
  });

  const togglePlay = () => {
    if (!video || isIntroActive()) return;
    console.warn("[SAMFLIX][PLAYER-DIAGNOSTIC] play/pause clicked", {
      paused: video.paused,
      ended: video.ended,
      currentTime: video.currentTime,
    });
    scheduleHide();
    if (video.paused || video.ended) {
      resetPlaybackIntent();
      setErrorMsg("");
      playVideo();
    } else {
      pauseVideo();
    }
  };

  const seekTo = (targetSec: number) => {
    if (!video || isIntroActive()) return;
    const d = maxDuration();
    if (!d || !Number.isFinite(d)) return;
    const clamped = Math.max(0, Math.min(d, targetSec));
    setCurrent(clamped);
    if (video.readyState >= 1) {
      try {
        video.currentTime = clamped;
      } catch {
        pendingResume = clamped;
      }
    } else {
      pendingResume = clamped;
    }
    scheduleHide();
  };

  const seekBy = (delta: number) => {
    if (!video) return;
    const base = Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : current();
    seekTo(base + delta);
    setFlash({ delta });
  };

  const seekToClientX = (clientX: number) => {
    if (!trackEl || !video) return;
    const d = maxDuration();
    if (!d) return;
    const rect = trackEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seekTo(ratio * d);
  };

  const setVolToClientY = (clientY: number) => {
    if (!volTrackEl || !video) return;
    const rect = volTrackEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
    video.volume = ratio;
    video.muted = ratio === 0;
    setVolume(ratio);
    setMuted(ratio === 0);
  };

  const toggleMute = () => {
    if (!video) return;
    const next = !muted();
    video.muted = next;
    setMuted(next);
    if (!next && volume() === 0) {
      video.volume = 0.8;
      setVolume(0.8);
    }
    scheduleHide();
  };

  const applySpeed = (rate: number) => {
    if (!video) return;
    video.playbackRate = rate;
    video.defaultPlaybackRate = rate;
    setSpeed(rate);
    setOpenPopover(null);
    scheduleHide();
  };

  const selectAudio = (idx: number) => {
    const aTracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<NativeTrack> }).audioTracks;
    if (aTracks) {
      for (let i = 0; i < aTracks.length; i += 1) {
        aTracks[i].enabled = i === idx;
      }
    }
    setAudioIndex(idx);
    setOpenPopover(null);
  };

  const selectSubtitle = (idx: number) => {
    const tTracks = video?.textTracks;
    if (tTracks) {
      for (let i = 0; i < tTracks.length; i += 1) {
        tTracks[i].mode = i === idx ? "showing" : "disabled";
      }
    }
    setSubIndex(idx);
    setOpenPopover(null);
  };

  const toggleFullscreen = async () => {
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => Promise<void> };
    const el = rootEl as HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> };
    const isFs = Boolean(document.fullscreenElement || doc.webkitFullscreenElement);
    if (!isFs) {
      try {
        await (el?.requestFullscreen || el?.webkitRequestFullscreen)?.call(el);
      } catch {
        // ignore
      }
      // Lock orientation to landscape on mobile devices that support it.
      const so = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      try {
        await so?.lock?.("landscape");
      } catch {
        // Not supported or not allowed; ignore.
      }
    } else {
      try {
        await (document.exitFullscreen || doc.webkitExitFullscreen)?.call(document);
      } catch {
        // ignore
      }
      const so = screen.orientation as ScreenOrientation & { unlock?: () => void };
      try {
        so?.unlock?.();
      } catch {
        // ignore
      }
    }
    scheduleHide();
  };

  const requestEpisodeSwitch = (ep: UnifiedEpisode) => {
    if (!props.onSelectEpisode) return;
    window.clearTimeout(endTransitionTimer);
    endTransitionTimer = undefined;
    resetPlaybackIntent();
    if (video && !video.paused) {
      try {
        video.pause();
      } catch {
        // ignore
      }
    }
    setBuffering(true);
    setEndingSoon(false);
    props.onSelectEpisode(ep);
  };

  const applyPendingResume = () => {
    if (!video) return;
    const d = maxDuration();
    if (pendingResume === null) {
      if (isSourceResetting) {
        isSourceResetting = false;
        if (video.currentTime > 0.25) {
          try {
            video.currentTime = 0;
          } catch {
            // ignore
          }
        }
        setCurrent(0);
      }
      return;
    }
    if (!d || !Number.isFinite(d) || d <= 0) {
      return;
    }
    const target = sanitizeResumeSeconds(pendingResume, d);
    pendingResume = null;
    isSourceResetting = false;
    if (target !== null) {
      try {
        video.currentTime = target;
      } catch {
        // ignore
      }
      setCurrent(target);
    } else {
      if (video.currentTime > 0.25) {
        try {
          video.currentTime = 0;
        } catch {
          // ignore
        }
      }
      setCurrent(0);
    }
  };

  const resetVideoElementForTransition = () => {
    attachSeq += 1;
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    if (!video) return;
    try {
      video.pause();
    } catch {
      // ignore
    }
    video.removeAttribute("src");
    video.load();
    try {
      video.currentTime = 0;
    } catch {
      // ignore
    }
  };

  const tryFallbackToAlternativeStream = (): boolean => {
    if (!props.onAutoFallbackStream || !props.streams?.length) return false;
    failedStreamKeys.add(streamKeyFor(props.stream));
    const remaining = props.streams.filter((s) => !failedStreamKeys.has(streamKeyFor(s)));
    if (!remaining.length) return false;
    const next = selectPreferredStream(remaining, loadPreferredSource(props.user));
    if (!next) return false;
    const cur = video && Number.isFinite(video.currentTime) && video.currentTime > 1
      ? video.currentTime
      : current();
    if (cur > 1 && !isSourceResetting) pendingResume = cur;
    retries = 0;
    setErrorMsg("");
    setBuffering(true);
    props.onAutoFallbackStream(next);
    return true;
  };

  const attachVideoSource = async (source: string, seqOverride?: number) => {
    const seq = ++attachSeq;
    const expectedPlayback = seqOverride ?? playbackSeq;
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    const isHls =
      source.includes("/stream/hls/") ||
      props.stream.mime_type.toLowerCase().includes("mpegurl") ||
      source.includes(".m3u8");
    if (isHls && !video.canPlayType("application/vnd.apple.mpegurl")) {
      try {
        // hls.js é carregado sob demanda: só entra no bundle quando o stream é HLS.
        const { default: Hls } = await import("hls.js");
        if (seq !== attachSeq || expectedPlayback !== playbackSeq || isClosing || !video) return;
        if (Hls.isSupported()) {
          const initialStartPosition =
            pendingResume !== null && Number.isFinite(pendingResume) && pendingResume > 5
              ? Math.floor(pendingResume)
              : -1;
          const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            startPosition: initialStartPosition,
            startFragPrefetch: true,
            maxBufferLength: 15,
            maxMaxBufferLength: 30,
            backBufferLength: 15,
          });
          hlsInstance = hls;
          hls.loadSource(source);
          hls.attachMedia(video);
          // hls.js finishes attaching the media asynchronously. Calling play only
          // immediately after attachMedia can be rejected before the manifest is
          // ready, leaving anime playback stuck on the player screen.
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (seq !== attachSeq || expectedPlayback !== playbackSeq || isClosing) return;
            if (!isIntroActive()) {
              playVideo();
            }
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (seq !== attachSeq || expectedPlayback !== playbackSeq || isClosing) return;
            if (data.fatal) {
              if (retries < 3) retryPlayback(false);
              else if (!tryFallbackToAlternativeStream()) {
                setBuffering(false);
                setPlaying(false);
                setErrorMsg("Falha ao reproduzir stream HLS. Tente outra fonte.");
              }
            }
          });
          return;
        }
      } catch {
        // Falha ao carregar hls.js: cai para o src direto abaixo.
      }
      if (seq !== attachSeq || expectedPlayback !== playbackSeq || isClosing || !video) return;
    }
    video.src = appendMediaFragmentStart(source, pendingResume);
    video.load();
    if (!isIntroActive()) {
      playVideo();
    }
  };

  const retryPlayback = (manual = false) => {
    if (!video) return;
    if (manual) retries = 0;
    retries += 1;
    const cur = video.currentTime > 1 ? video.currentTime : current();
    if (cur > 1 && !isSourceResetting) pendingResume = cur;
    setErrorMsg("");
    setBuffering(true);
    usingCacheSource = false;
    void attachVideoSource(streamUrl(props.settings, props.stream, false), playbackSeq);
  };

  const resetCacheState = () => {
    cacheLookupAbort?.abort();
    cacheLookupAbort = undefined;
    usingCacheSource = false;
    cacheFailed = false;
    setCacheStatus("off");
  };

  const beginPlaybackForStream = (stream: Stream, seq: number) => {
    resetCacheState();
    const startWithUrl = (url: string, fromCache: boolean) => {
      if (seq !== playbackSeq || isClosing || !video) return;
      usingCacheSource = fromCache;
      untrack(() => {
        video.playbackRate = speed();
        video.defaultPlaybackRate = speed();
        video.volume = volume();
        video.muted = muted();
      });
      void attachVideoSource(url, seq);
    };

    const token = cacheTokenFor(stream);
    if (isHlsStream(stream) || !isCacheEnabled() || !token || !stream.cache_playback_url) {
      startWithUrl(streamUrl(props.settings, stream, false), false);
      return;
    }

    setCacheStatus("checking");
    const controller = new AbortController();
    cacheLookupAbort = controller;
    const lookupTimeoutMs = effectiveCacheLookupTimeoutMs(CACHE_LOOKUP_TIMEOUT_MS, isIntroActive());
    const timer = window.setTimeout(() => controller.abort(), lookupTimeoutMs);
    void fetchCacheAvailability(props.settings, stream, { signal: controller.signal }).then((avail) => {
      window.clearTimeout(timer);
      if (cacheLookupAbort !== controller || seq !== playbackSeq || isClosing) return;
      const chosen = selectPlaybackSource(props.settings, stream, avail, cacheFailed);
      if (chosen.mode === "cache") {
        setCacheStatus(avail?.fully_cached ? "hit" : "partial");
        debugCache("lookup", avail?.fully_cached ? "hit" : "partial");
        startWithUrl(chosen.url, true);
      } else {
        setCacheStatus("origin");
        debugCache("lookup", "origin");
        startWithUrl(chosen.url, false);
      }
    });
  };

  const togglePopover = (id: PopoverId) => {
    setOpenPopover((prev) => (prev === id ? null : id));
    scheduleHide();
  };

  // Load Wyzie external subtitles asynchronously. Defer while the intro is idle/loading
  // so it does not compete with intro fetch and initial video metadata/manifest requests.
  const subsFetchKey = createMemo(() => {
    const phase = introPhase();
    if (phase === "idle" || phase === "loading") return "";
    const url = props.stream.subtitles_url || "";
    return url ? `${props.stream.token}\n${url}` : "";
  });

  createEffect(
    on(
      subsFetchKey,
      (key) => {
        subsController?.abort();
        if (video?.textTracks) {
          for (let i = 0; i < video.textTracks.length; i += 1) {
            video.textTracks[i].mode = "disabled";
          }
        }
        setWyzieSubs([]);
        setWyzieStatus("");
        setSubIndex(-1);
        if (!key) return;
        const sep = key.indexOf("\n");
        const url = sep >= 0 ? key.slice(sep + 1) : "";
        if (!url) return;
        const controller = new AbortController();
        subsController = controller;
        setWyzieStatus("Buscando legendas...");
        api<SubtitlesResponse>(props.settings, url)
          .then((res) => {
            if (controller.signal.aborted) return;
            if (!res.subtitles.length) {
              setWyzieStatus(
                res.status === "disabled"
                  ? ""
                  : res.status === "unavailable"
                    ? "Legendas temporariamente indisponíveis."
                    : "Sem legendas disponíveis.",
              );
              return;
            }
            setWyzieSubs(res.subtitles);
            setWyzieStatus("");
            queueMicrotask(() => syncTracks());
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            setWyzieSubs([]);
            setWyzieStatus("Legendas indisponíveis (reprodução normal).");
          });
        onCleanup(() => controller.abort());
      },
    ),
  );

  // Reload video when the active stream or playback unit changes.
  createEffect(
    on(
      () => [
        props.stream.token,
        props.stream.playback_url,
        props.stream.cache_playback_url ?? "",
        props.cacheContext?.mediaType ?? "movie",
        props.cacheContext?.id ?? 0,
        props.seasonNumber ?? props.cacheContext?.season ?? 0,
        props.currentEpisodeNumber ?? props.cacheContext?.episode ?? 0,
      ] as const,
      ([token, playbackUrl, , mediaType, id, season, episode]) => {
        if (!video) return;
        const streamIdentity = `${token}:${playbackUrl}`;
        const nextUnit: PlaybackUnitIdentity = { mediaType, id, season, episode };
        const sameUnit =
          loadedUnit !== null &&
          loadedUnit.mediaType === nextUnit.mediaType &&
          loadedUnit.id === nextUnit.id &&
          loadedUnit.season === nextUnit.season &&
          loadedUnit.episode === nextUnit.episode;
        if (sameUnit && streamIdentity === loadedStreamIdentity) return;

        window.clearTimeout(endTransitionTimer);
        endTransitionTimer = undefined;

        let savedPositionSeconds: number | null = null;
        try {
          const rawSaved = Number(localStorage.getItem(resumeKeyFor(props.stream, nextUnit)) || "0");
          if (Number.isFinite(rawSaved) && rawSaved > 5) {
            savedPositionSeconds = rawSaved;
          } else if (
            typeof props.resumePositionSeconds === "number" &&
            Number.isFinite(props.resumePositionSeconds) &&
            props.resumePositionSeconds > 5
          ) {
            savedPositionSeconds = props.resumePositionSeconds;
          }
        } catch {
          savedPositionSeconds =
            typeof props.resumePositionSeconds === "number" &&
            Number.isFinite(props.resumePositionSeconds) &&
            props.resumePositionSeconds > 5
              ? props.resumePositionSeconds
              : null;
        }

        const startMode: PlaybackStartMode = props.startMode ?? "resume";
        const plan = planStreamTransition({
          prevUnit: loadedUnit,
          nextUnit,
          prevStreamIdentity: loadedStreamIdentity,
          nextStreamIdentity: streamIdentity,
          currentSeconds: untrack(() => current()),
          startMode,
          savedPositionSeconds,
        });

        if (!sameUnit) failedStreamKeys = new Set<string>();
        loadedUnit = nextUnit;
        loadedStreamIdentity = streamIdentity;
        loadedStreamRef = props.stream;
        const seq = ++playbackSeq;
        retries = 0;
        lastExitFillKey = "";
        setErrorMsg("");
        setBuffering(true);
        setPlaying(false);
        setEndingSoon(false);
        setEndTransition(null);
        resetPlaybackIntent();

        pendingResume = plan.pendingResumeSeconds;
        if (plan.kind !== "quality_switch") {
          isSourceResetting = true;
          setCurrent(0);
          setDuration(0);
          setBuffered(0);
          resetVideoElementForTransition();
        } else {
          isSourceResetting = false;
        }

        if (
          shouldPlayBrandIntro({
            planKind: plan.kind,
            unit: nextUnit,
            lastIntroUnitKey: introPlayedForUnit,
          })
        ) {
          startBrandIntro(playbackUnitKey(nextUnit));
        }

        beginPlaybackForStream(props.stream, seq);
      },
    ),
  );

  onMount(() => {
    barPlayBtn?.focus();
    const touchDistance = (touches: TouchList) => {
      if (touches.length < 2) return 0;
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.hypot(dx, dy);
    };
    const onTouchStart = (e: TouchEvent) => {
      if (locked()) return;
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        touchStartTime = Date.now();
        touchMoved = false;
      }
      if (e.touches.length === 2) {
        pinchStartDist = touchDistance(e.touches);
        touchMoved = true;
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (locked()) return;
      if (e.touches.length === 1) {
        const dx = e.touches[0].clientX - touchStartX;
        const dy = e.touches[0].clientY - touchStartY;
        if (Math.hypot(dx, dy) > 10) touchMoved = true;
      }
      if (e.touches.length === 2 && pinchStartDist > 0) {
        const d = touchDistance(e.touches);
        const ratio = d / pinchStartDist;
        if (ratio > 1.15) setCoverMode(true);
        else if (ratio < 0.85) setCoverMode(false);
        touchMoved = true;
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (locked()) return;
      const wasTap =
        !touchMoved &&
        Date.now() - touchStartTime < 300 &&
        pinchStartDist === 0 &&
        (e.changedTouches?.length ?? 0) <= 1;
      if (wasTap) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest("button, .pv-panel, .player-popover, .player-bar, .player-top, .player-error, .pv-bright")) {
          const x = e.changedTouches[0].clientX;
          const side = x < window.innerWidth / 3 ? -1 : x > (window.innerWidth * 2) / 3 ? 1 : 0;
          const double = side !== 0 && side === lastTap.side && e.timeStamp - lastTap.time < 300;
          lastTap = { time: e.timeStamp, side };
          if (openPopover() !== null) {
            setOpenPopover(null);
          } else if (double) {
            seekBy(side * 10);
          } else if (!controlsVisible()) {
            setControlsVisible(true);
            scheduleHide();
          } else {
            clearTimeout(hideTimer);
            setControlsVisible(false);
          }
          try { e.preventDefault(); } catch { /* ignore */ }
        }
      }
      pinchStartDist = 0;
    };
    rootEl.addEventListener("touchstart", onTouchStart, { passive: true });
    rootEl.addEventListener("touchmove", onTouchMove, { passive: true });
    rootEl.addEventListener("touchend", onTouchEnd, { passive: false });
    rootEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element };
      setFullscreen(Boolean(document.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    const onKeyDown = (e: KeyboardEvent) => {
      if (locked() && e.key !== "Escape") return;
      scheduleHide();
      if (e.key === "Escape") {
        if (openPopover() !== null) {
          e.preventDefault();
          e.stopPropagation();
          setOpenPopover(null);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
        return;
      }

      if (isIntroActive()) return;

      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleFullscreen();
        return;
      }
      if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        toggleMute();
        return;
      }
      if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        togglePlay();
        return;
      }
      if (e.key === "j" || e.key === "J") {
        e.preventDefault();
        seekBy(-10);
        return;
      }
      if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        seekBy(10);
        return;
      }
      if ((e.key === "s" || e.key === "S") && showSkipOp()) {
        e.preventDefault();
        handleSkipOpening();
        return;
      }

      if (document.activeElement === trackEl && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.key === "ArrowRight" ? 10 : -10);
        return;
      }

      if (e.key === " " && document.activeElement?.tagName !== "BUTTON") {
        e.preventDefault();
        togglePlay();
      }
    };

    const onPointerUp = () => {
      isScrubbing = false;
      isVolDragging = false;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (isScrubbing) seekToClientX(e.clientX);
      if (isVolDragging) setVolToClientY(e.clientY);
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointermove", onPointerMove);

    const onExitCache = () => {
      triggerExitSaveAndFill(true);
    };
    window.addEventListener("beforeunload", onExitCache);
    window.addEventListener("pagehide", onExitCache);

    onCleanup(() => {
      isClosing = true;
      triggerExitSaveAndFill(true);
      releaseIntroVideo();
      subsController?.abort();
      // Queue the final R2 fill before releasing the lookup state. The old
      // order aborted the fill and cleared its availability first, so leaving
      // the player never persisted the segment being watched.
      onExitCache();
      cacheLookupAbort?.abort();
      cacheLookupAbort = undefined;
      setCacheStatus("off");
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
      window.clearTimeout(hideTimer);
      window.clearTimeout(endTransitionTimer);
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("beforeunload", onExitCache);
      window.removeEventListener("pagehide", onExitCache);
      rootEl.removeEventListener("touchstart", onTouchStart);
      rootEl.removeEventListener("touchmove", onTouchMove);
      rootEl.removeEventListener("touchend", onTouchEnd);
      rootEl.removeEventListener("touchcancel", onTouchEnd);
      if (document.fullscreenElement === rootEl) {
        document.exitFullscreen?.().catch(() => undefined);
      }
      if (video) {
        pauseVideo();
        video.removeAttribute("src");
        video.load();
      }
    });
  });

  const episodeBadge = () => props.subtitle || props.stream.title;
  const qualityBadge = () => props.stream.quality || "Original";
  const animeAudioStreams = createMemo(() =>
    (props.streams || []).filter((stream) => stream.kind === "dub" || stream.kind === "sub"),
  );

  return (
    <div
      ref={rootEl}
      class="cinema-player"
      classList={{ "cinema-player--v2": !tvMode(), "cinema-player--locked": locked(), "cinema-player--idle": !showChrome(), "cinema-player--finishing": endTransition() === "film" }}
      role="region"
      aria-label={`Player: ${props.title}`}
      onMouseMove={scheduleHide}
      data-lenis-prevent
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        if ((e.target as HTMLElement).closest(".player-popover, .player-bar, .player-top, .center-play, .player-error")) return;
        if (openPopover() !== null) {
          setOpenPopover(null);
          return;
        }
        if (touch || locked()) return;
        if (!controlsVisible()) {
          setControlsVisible(true);
          scheduleHide();
          return;
        }
        togglePlay();
      }}
    >
      <style ref={cueStyleEl} />
      {/* Full-bleed Video Surface */}
      <video
        ref={video}
        class="cinema-player__video"
        style={{ "object-fit": coverMode() ? "cover" : "contain" }}
        preload="auto"
        playsinline
        poster={props.posterUrl || undefined}
        onLoadStart={() => setBuffering(true)}
        onWaiting={() => setBuffering(true)}
        onStalled={() => setBuffering(true)}
        onSeeking={() => setBuffering(true)}
        onSeeked={() => {
          setBuffering(false);
          updateBuffer();
          checkContentReadyForIntro();
        }}
        onLoadedData={() => {
          checkContentReadyForIntro();
        }}
        onCanPlay={() => {
          setBuffering(false);
          checkContentReadyForIntro();
        }}
        onCanPlayThrough={() => {
          setBuffering(false);
          checkContentReadyForIntro();
        }}
        onPlay={() => {
          if (userPaused) {
            video.pause();
            setPlaying(false);
            return;
          }
          setPlaying(true);
        }}
        onPlaying={() => {
          if (isIntroActive()) {
            video.pause();
            setPlaying(false);
            return;
          }
          if (introPhase() === "handoff") {
            completeIntroHandoff();
          }
          stopWatchLoading();
          if (userPaused) {
            video.pause();
            setPlaying(false);
            return;
          }
          setPlaying(true);
          setBuffering(false);
          setErrorMsg("");
          scheduleHide();
        }}
        onPause={() => {
          setPlaying(false);
          if (!isSourceResetting) {
            saveLocalPosition();
          }
          if (!isClosing) {
            scheduleHide();
          }
        }}
        onEnded={() => {
          if (isSourceResetting || isClosing) return;
          setPlaying(false);
          const stream = loadedStreamRef ?? props.stream;
          const unit = loadedUnit ?? currentUnitIdentity();
          clearSavedPosition(stream, unit);
          triggerExitSaveAndFill(false);
          const next = nextEpisode();
          if (next && props.onSelectEpisode) {
            setEndTransition("episode");
            window.clearTimeout(endTransitionTimer);
            endTransitionTimer = window.setTimeout(() => {
              endTransitionTimer = undefined;
              if (!isClosing) requestEpisodeSwitch(next);
            }, 1100);
          } else {
            alignHistoryTarget();
            setEndTransition("film");
            window.clearTimeout(endTransitionTimer);
            endTransitionTimer = window.setTimeout(() => {
              endTransitionTimer = undefined;
              if (!isClosing) {
                props.onFilmFinished?.();
                props.onClose();
              }
            }, 5200);
          }
        }}
        onTimeUpdate={() => {
          if (isClosing || isSourceResetting || isIntroActive()) return;
          if (!isScrubbing && video) {
            setCurrent(video.currentTime);
            updateBuffer();
            const d = maxDuration();
            const remaining = d > 0 ? d - video.currentTime : Infinity;
            setEndingSoon(remaining > 0.5 && remaining <= 10);
            if (Date.now() - lastSaveAt > 5000) {
              saveLocalPosition();
            }
          }
        }}
        onProgress={updateBuffer}
        onDurationChange={() => {
          if (isSourceResetting && pendingResume === null && !video?.currentSrc) return;
          setDuration(maxDuration());
          applyPendingResume();
        }}
        onLoadedMetadata={() => {
          const d = maxDuration();
          setDuration(d);
          syncTracks();
          applyPendingResume();
          updateBuffer();
        }}
        onError={() => {
          if (isClosing || isSourceResetting) return;
          if (usingCacheSource) {
            usingCacheSource = false;
            cacheFailed = true;
            setCacheStatus("origin");
            debugCache("fallback", "origin");
            const cur = video.currentTime > 1 ? video.currentTime : current();
            if (cur > 1) pendingResume = cur;
            setErrorMsg("");
            setBuffering(true);
            void attachVideoSource(streamUrl(props.settings, props.stream, false), playbackSeq);
            return;
          }
          if (retries < 3) {
            retryPlayback(false);
          } else if (!tryFallbackToAlternativeStream()) {
            setBuffering(false);
            setPlaying(false);
            setErrorMsg("Falha ao carregar o vídeo. Verifique a conexão com o servidor.");
          }
        }}
      >
        <For each={allSubtitleTracks()}>
          {(track) => (
            <track
              kind="subtitles"
              src={subtitleUrl(props.settings, track.vtt_url)}
              srclang={track.language}
              label={track.display}
              onLoad={() => syncTracks()}
            />
          )}
        </For>
      </video>

      {/* Cinema Scrims */}
      <Show when={showIntroOverlay()}>
        <div class="player-intro" role="presentation" aria-label="Introdução MSFLIX">
          <Show when={isIntroActive()}>
            <video
              ref={(el) => {
                introVideo = el;
              }}
              class="player-intro__video"
              src={BRAND_INTRO_SRC}
              preload="auto"
              playsinline
              disableremoteplayback
              onLoadedData={() => {
                if (!isIntroActive() || isClosing) return;
                introReady = true;
                tryReleaseWatchLoader();
              }}
              onCanPlay={() => {
                if (!isIntroActive() || isClosing) return;
                introReady = true;
                tryReleaseWatchLoader();
              }}
              onPlaying={() => {
                if (!isIntroActive() || isClosing) return;
                window.clearTimeout(introLoadTimer);
                introLoadTimer = undefined;
                setIntroPhase("playing");
              }}
              onEnded={() => finishIntro("ended")}
              onError={() => finishIntro("error")}
            />
          </Show>
        </div>
      </Show>

      <div class="pv-dim" style={{ opacity: 1 - brightness() }} aria-hidden="true" />
      <div class="cinema-player__scrim-top" classList={{ "is-hidden": !showChrome() }} aria-hidden="true" />
      <div class="cinema-player__scrim-bottom" classList={{ "is-hidden": !showChrome() }} aria-hidden="true" />

      <Show when={endingSoon() && !endTransition()}>
        <div class="playback-ending-soon" role="status" aria-live="polite">
          <span class="playback-ending-soon__dot" aria-hidden="true" />
          <span>{hasEpisodeFlow() ? "Próximo episódio em breve" : "O filme está terminando"}</span>
          <strong>{Math.max(1, Math.ceil(maxDuration() - current()))}s</strong>
        </div>
      </Show>

      <Show when={endTransition() === "film"}>
        <div class="playback-finish playback-finish--film" role="status" aria-live="polite">
          <div class="playback-finish__poster-wrap">
            <Show when={props.posterUrl}>
              {(poster) => <img class="playback-finish__poster" src={poster()} alt="" />}
            </Show>
          </div>
          <div class="playback-finish__history-target">
            <span class="playback-finish__history-icon"><ClockIcon size={34} /></span>
            <span class="playback-finish__complete"><CheckIcon size={26} /></span>
          </div>
          <span class="playback-finish__label">Adicionado ao histórico</span>
        </div>
      </Show>

      <Show when={endTransition() === "episode"}>
        <div class="playback-finish playback-finish--episode" role="status" aria-live="polite">
          <img src="/logo.svg" alt="MSflix" class="playback-finish__logo" />
          <SnowflakeLoader label="Carregando próximo episódio" />
        </div>
      </Show>

      {/* Top Bar */}
      <header class="player-top" classList={{ "is-hidden": !showChrome() }}>
        <div class="player-top__left">
          <button
            type="button"
            class="btn btn--secondary btn--sm nav-item focusable"
            onClick={(e) => {
              e.stopPropagation();
              console.warn("[SAMFLIX][PLAYER-DIAGNOSTIC] voltar clicked");
              props.onClose();
            }}
          >
            <ArrowBackIcon size={18} />
            <span>VOLTAR</span>
          </button>

          <Show when={props.onGoHome}>
            <button
              type="button"
              class="brand-btn player-top__logo nav-item focusable"
              aria-label="Ir para início"
              onClick={() => props.onGoHome?.()}
            >
              <img src="/logo.svg" alt="MSflix" class="brand-logo" width="500" height="199" />
            </button>
          </Show>
        </div>

        <strong class="pv-title">{props.title}</strong>
        <div class="player-top__badges">
          <span class="player-badge">{episodeBadge()}</span>
          <Show when={!props.isAnime}>
            <span class="player-badge player-badge--mono">{qualityBadge()}</span>
          </Show>
          <Show when={!tvMode()}>
            <button type="button" class="pv-icon" aria-label="Bloquear tela" onClick={() => { setOpenPopover(null); setLocked(true); peekUnlock(); }}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 11h14v10H5zM8 11V7a4 4 0 018 0v4" /></svg>
            </button>
            <button type="button" class="pv-icon" aria-label="Tela cheia" onClick={() => void toggleFullscreen()}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></svg>
            </button>
            <button type="button" class="pv-icon" aria-label="Fechar player" onClick={() => props.onClose()}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </Show>
        </div>
      </header>

      {/* Center Stage: Minimal Spinner (no box/text) or Error or Play/Pause */}
      <div class="cinema-player__center">
        <Show when={errorMsg()}>
          <div class="player-error" role="alert">
            <p>{errorMsg()}</p>
            <button
              type="button"
              class="btn btn--red nav-item focusable"
              onClick={() => retryPlayback(true)}
            >
              <RetryIcon size={18} />
              <span>Tentar novamente</span>
            </button>
          </div>
        </Show>

        <Show when={!errorMsg() && (buffering() || props.switchingEpisode)}>
          <SnowflakeLoader label={props.switchingEpisode ? "Carregando episódio" : "Carregando vídeo"} />
        </Show>

        <Show when={!errorMsg() && !buffering() && !props.switchingEpisode}>
          <div class="pv-center">
            <Show when={!tvMode()}>
              <button type="button" class="pv-skip" classList={{ "is-hidden": !showChrome() }} aria-label="Voltar 10 segundos" onClick={() => { seekBy(-10); scheduleHide(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><g><path d="M12 4a9 9 0 11-8.5 6" /><path d="M13 1l-3 3 3 3" /></g><text x="12" y="16.3">10</text></svg></button>
            </Show>
          <button
            type="button"
            class="center-play nav-item focusable"
            classList={{ "is-hidden": !showChrome() }}
            aria-label={playing() ? "Pausar reprodução" : "Continuar reprodução"}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
          >
            <Show when={playing()} fallback={<PlayIcon size={40} />}>
              <PauseIcon size={40} />
            </Show>
          </button>
            <Show when={!tvMode()}>
              <button type="button" class="pv-skip" classList={{ "is-hidden": !showChrome() }} aria-label="Avançar 10 segundos" onClick={() => { seekBy(10); scheduleHide(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="matrix(-1 0 0 1 24 0)"><path d="M12 4a9 9 0 11-8.5 6" /><path d="M13 1l-3 3 3 3" /></g><text x="12" y="16.3">10</text></svg></button>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={showSkipOp()}>
        <button
          type="button"
          class="skip-intro-btn nav-item focusable"
          onClick={(e) => {
            e.stopPropagation();
            handleSkipOpening();
          }}
        >
          <span>Pular abertura</span>
          <SkipNextIcon size={18} />
        </button>
      </Show>

      <Show when={!tvMode() && showChrome()}>
        <div class="pv-bright" role="slider" tabindex="0" aria-label="Brilho do vídeo" aria-orientation="vertical"
          aria-valuemin="30" aria-valuemax="100" aria-valuenow={Math.round(brightness() * 100)}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); dragBrightness(e); }}
          onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) dragBrightness(e); }}
          onKeyDown={(e) => {
            const step = e.key === "ArrowUp" ? 0.1 : e.key === "ArrowDown" ? -0.1 : 0;
            if (!step) return;
            e.preventDefault();
            e.stopPropagation();
            setBrightness(Math.min(1, Math.max(0.3, brightness() + step)));
          }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" /></svg>
          <span><i style={{ height: `${((brightness() - 0.3) / 0.7) * 100}%` }} /></span>
        </div>
      </Show>
      <Show when={locked()}>
        <div class="pv-lock" onClick={(e) => { e.stopPropagation(); peekUnlock(); }}>
          <Show when={unlockVisible()}>
            <button type="button" onClick={(e) => { e.stopPropagation(); setLocked(false); scheduleHide(); }}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 11h14v10H5zM8 11V7a4 4 0 017.5-2" /></svg>
              Destravar
            </button>
          </Show>
        </div>
      </Show>
      <Show when={flash()} keyed>
        {(f) => (
          <div class="pv-flash" classList={{ "is-right": f.delta > 0 }} aria-hidden="true" onAnimationEnd={() => setFlash(null)}>
            {f.delta > 0 ? "+" : "−"}{Math.abs(f.delta)}s
          </div>
        )}
      </Show>
      <Show when={!tvMode() && panelKind()} keyed>
        {(kind) => (
          <PlayerPanel
            kind={kind}
            onClose={() => setOpenPopover(null)}
            seasons={props.seasons ?? []}
            season={props.seasonNumber ?? 1}
            episode={props.currentEpisodeNumber}
            episodes={props.episodes ?? []}
            loadEpisodes={props.loadEpisodes}
            onEpisode={(ep) => { setOpenPopover(null); requestEpisodeSwitch(ep); }}
            poster={props.posterUrl}
            subs={[
              { label: "Desativadas", active: subIndex() === -1, pick: () => selectSubtitle(-1) },
              ...subtitleItems().map((item, i) => ({ label: item.label, active: subIndex() === i, pick: () => selectSubtitle(i) })),
            ]}
            subsNote={wyzieStatus() || "Nenhuma legenda disponível"}
            audios={animeAudioStreams().length
              ? animeAudioStreams().map((st) => ({ label: st.kind === "dub" ? "Dublado PT-BR" : "Legendado Original", active: st.file_name === props.stream.file_name, pick: () => { setOpenPopover(null); props.onSelectStream?.(st); } }))
              : audioTracksList().map((name, i) => ({ label: name, active: audioIndex() === i, pick: () => selectAudio(i) }))}
            speeds={SPEEDS.map((rate) => ({ label: rate === 1 ? "1x Normal" : `${rate}x`, active: speed() === rate, pick: () => applySpeed(rate) }))}
            sources={(props.streams ?? []).map((st) => ({ label: st.quality || "Original", hint: st.file_name, active: st.file_name === props.stream.file_name, pick: () => { setOpenPopover(null); props.onSelectStream?.(st); } }))}
            look={subStyle()}
            colors={SUB_COLORS}
            onLook={(look) => setSubStyle({ ...subStyle(), ...look } as SubtitleStyle)}
            onResetLook={() => setSubStyle({ ...DEFAULT_SUB_STYLE })}
          />
        )}
      </Show>

      {/* Bottom Controls Dock */}
      <footer class="player-bar" classList={{ "is-hidden": !showChrome() }}>
        {/* Scrubber Row */}
        <div class="player-scrubber-row">
          <span class="player-time">{formatTime(current())}</span>
          <div
            ref={trackEl}
            role="slider"
            tabindex="0"
            class="player-track nav-item focusable"
            aria-label="Progresso da reprodução"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progressRatio() * 100)}
            onPointerDown={(e) => {
              e.stopPropagation();
              isScrubbing = true;
              seekToClientX(e.clientX);
            }}
          >
            <div class="player-track__bg">
              <div
                class="player-track__buffer"
                style={{ transform: `scaleX(${buffered()})` }}
              />
              <div
                class="player-track__fill"
                style={{ transform: `scaleX(${progressRatio()})` }}
              />
            </div>
            <span
              class="player-track__thumb"
              style={{ transform: `translate(-50%, -50%)`, left: `${progressRatio() * 100}%` }}
              aria-hidden="true"
            />
          </div>
          <span class="player-time player-time--end">{formatTime(duration())}</span>
        </div>

        {/* Controls Row */}
        <div class="player-controls-row">
          {/* Left */}
          <div class="player-controls-group">
            <button
              ref={barPlayBtn}
              type="button"
              class="player-ctrl player-ctrl--primary nav-item focusable"
              aria-label={playing() ? "Pausar" : "Reproduzir"}
              onClick={(e) => {
                e.stopPropagation();
                togglePlay();
              }}
            >
              <Show when={playing()} fallback={<PlayIcon size={22} />}>
                <PauseIcon size={22} />
              </Show>
            </button>

            <button
              type="button"
              class="player-ctrl nav-item focusable"
              aria-label="Voltar 10 segundos"
              onClick={() => seekBy(-10)}
            >
              <Replay10Icon size={24} />
            </button>

            <button
              type="button"
              class="player-ctrl nav-item focusable"
              aria-label="Avançar 10 segundos"
              onClick={() => seekBy(10)}
            >
              <Forward10Icon size={24} />
            </button>

            <div class="player-popover-wrap">
              <button
                type="button"
                class="player-ctrl nav-item focusable"
                aria-label="Volume"
                aria-expanded={openPopover() === "volume"}
                onClick={() => togglePopover("volume")}
              >
                <Show when={!muted() && volume() > 0} fallback={<VolumeOffIcon size={22} />}>
                  <VolumeUpIcon size={22} />
                </Show>
              </button>

              <Show when={openPopover() === "volume"}>
                <div class="player-popover player-popover--volume" role="dialog" aria-label="Volume">
                  <div
                    ref={volTrackEl}
                    class="volume-track"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      isVolDragging = true;
                      setVolToClientY(e.clientY);
                    }}
                  >
                    <div
                      class="volume-track__fill"
                      style={{ transform: `scaleY(${muted() ? 0 : volume()})` }}
                    />
                  </div>
                  <button
                    type="button"
                    class="player-ctrl player-ctrl--sm nav-item focusable"
                    aria-label={muted() ? "Ativar áudio" : "Silenciar"}
                    onClick={toggleMute}
                  >
                    <Show when={muted()} fallback={<VolumeUpIcon size={18} />}>
                      <VolumeOffIcon size={18} />
                    </Show>
                  </button>
                </div>
              </Show>
            </div>
          </div>

          {/* Center Title */}
          <div class="player-now-playing">
            <span class="player-now-playing__title">{props.title}</span>
          </div>

          {/* Right */}
          <div class="player-controls-group">
            <Show when={nextEpisode()}>
              {(next) => (
                <div class="player-popover-wrap">
                  <button
                    type="button"
                    class="player-ctrl nav-item focusable"
                    data-label="Próximo ep."
                    aria-label="Próximo episódio"
                    aria-expanded={openPopover() === "next"}
                    onClick={() => { setOpenPopover(null); requestEpisodeSwitch(next()); }}
                  >
                    <SkipNextIcon size={24} />
                  </button>

                  
                </div>
              )}
            </Show>

            <Show when={(props.episodes || []).length > 0}>
              <div class="player-popover-wrap">
                <button
                  type="button"
                  class="player-ctrl nav-item focusable"
                  data-label="Episódios"
                  aria-label="Lista de episódios"
                  aria-expanded={openPopover() === "episodes"}
                  onClick={() => togglePopover("episodes")}
                >
                  <EpisodesIcon size={22} />
                </button>

                <Show when={openPopover() === "episodes"}>
                  <div class="player-popover player-popover--wide" role="dialog" aria-label="Lista de episódios">
                    <span class="player-popover__title">{props.title}</span>
                    <div class="player-popover__list">
                      <For each={props.episodes}>
                        {(ep) => (
                          <button
                            type="button"
                            class="popover-item nav-item focusable"
                            classList={{ "is-active": ep.episodeNumber === props.currentEpisodeNumber }}
                            onClick={() => {
                              setOpenPopover(null);
                              requestEpisodeSwitch(ep);
                            }}
                          >
                            <span>{ep.episodeNumber} - {ep.name}</span>
                            <Show when={ep.runtimeMinutes}>
                              <span class="mono-badge">{ep.runtimeMinutes}m</span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
              </div>
            </Show>

            <Show when={!props.isAnime && (props.streams || []).length > 1}>
              <div class="player-popover-wrap">
                <button
                  type="button"
                  class="player-ctrl nav-item focusable"
                  data-label="Fontes"
                  aria-label="Selecionar fonte do arquivo"
                  aria-expanded={openPopover() === "quality"}
                  onClick={() => togglePopover("quality")}
                >
                  <LayersIcon size={21} />
                </button>

                <Show when={openPopover() === "quality"}>
                  <div class="player-popover player-popover--wide" role="dialog" aria-label="Fontes disponíveis">
                    <span class="player-popover__title">Qualidade / Fonte</span>
                    <div class="player-popover__list">
                      <For each={props.streams}>
                        {(s) => (
                          <button
                            type="button"
                            class="popover-item nav-item focusable"
                            classList={{ "is-active": s.file_name === props.stream.file_name }}
                            onClick={() => {
                              setOpenPopover(null);
                              props.onSelectStream?.(s);
                            }}
                          >
                            <span>{s.quality || "Original"}</span>
                            <span class="mono-badge">{bytes(s.size_bytes)}</span>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
              </div>
            </Show>

            <div class="player-popover-wrap">
              <button
                type="button"
                class="player-ctrl nav-item focusable"
                data-label="Áudio e legendas"
                aria-label="Áudio e legendas"
                aria-expanded={openPopover() === "subtitles"}
                onClick={() => {
                  syncTracks();
                  togglePopover("subtitles");
                }}
              >
                <SubtitlesIcon size={22} />
              </button>

              <Show when={openPopover() === "subtitles"}>
                <div class="player-popover player-popover--two-col player-popover--subs" role="dialog" aria-label="Áudio e legendas">
                  <div class="player-popover__col">
                    <span class="player-popover__title">Áudio</span>
                    <Show
                      when={animeAudioStreams().length > 0}
                      fallback={
                        <Show
                          when={audioTracksList().length > 0}
                          fallback={<span class="popover-note">Faixa original do arquivo</span>}
                        >
                          <For each={audioTracksList()}>
                            {(name, idx) => (
                              <button
                                type="button"
                                class="popover-item nav-item focusable"
                                classList={{ "is-active": audioIndex() === idx() }}
                                onClick={() => selectAudio(idx())}
                              >
                                <span>{name}</span>
                              </button>
                            )}
                          </For>
                        </Show>
                      }
                    >
                      <For each={animeAudioStreams()}>
                        {(stream) => (
                          <button
                            type="button"
                            class="popover-item nav-item focusable"
                            classList={{ "is-active": stream.file_name === props.stream.file_name }}
                            onClick={() => {
                              setOpenPopover(null);
                              props.onSelectStream?.(stream);
                            }}
                          >
                            <span>{stream.kind === "dub" ? "Dublado PT-BR" : "Legendado Original"}</span>
                          </button>
                        )}
                      </For>
                    </Show>
                  </div>
                  <div class="player-popover__col">
                    <span class="player-popover__title">Legendas</span>
                    <Show
                      when={subtitleItems().length > 0}
                      fallback={<span class="popover-note">{wyzieStatus() || "Nenhuma legenda disponível"}</span>}
                    >
                      <div class="player-popover__list player-popover__list--subs">
                        <For each={subtitleItems()}>
                          {(item, idx) => (
                            <button
                              type="button"
                              class="popover-item nav-item focusable"
                              classList={{ "is-active": subIndex() === idx() }}
                              onClick={() => selectSubtitle(idx())}
                            >
                              <span>{item.label}</span>
                            </button>
                          )}
                        </For>
                      </div>
                      <button
                        type="button"
                        class="popover-item nav-item focusable"
                        classList={{ "is-active": subIndex() === -1 }}
                        onClick={() => selectSubtitle(-1)}
                      >
                        <span>Desativadas</span>
                      </button>
                    </Show>
                  </div>
                  <button
                    type="button"
                    class="popover-item subtitle-config__toggle nav-item focusable"
                    aria-expanded={subConfigOpen()}
                    onClick={() => setSubConfigOpen((v) => !v)}
                  >
                    <span>Configurar legendas</span>
                    <span>{subConfigOpen() ? "▲" : "▼"}</span>
                  </button>
                  <Show when={subConfigOpen()}>
                    <div class="subtitle-config">
                      <div class="subtitle-config__row">
                        <span class="subtitle-config__label">Tamanho</span>
                        <div class="subtitle-config__options">
                          <For each={[{ value: 85, label: "Pequena" }, { value: 100, label: "Média" }, { value: 130, label: "Grande" }]}>
                            {(opt) => (
                              <button
                                type="button"
                                class="subtitle-config__btn nav-item focusable"
                                classList={{ "is-active": subStyle().size === opt.value }}
                                onClick={() => setSubStyle({ ...subStyle(), size: opt.value })}
                              >
                                {opt.label}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                      <div class="subtitle-config__row">
                        <span class="subtitle-config__label">Altura</span>
                        <div class="subtitle-config__slider-wrap">
                          <input
                            type="range"
                            class="subtitle-config__slider"
                            min="0"
                            max="120"
                            step="4"
                            value={subStyle().height}
                            aria-label="Altura das legendas"
                            onInput={(e) => setSubStyle({ ...subStyle(), height: Number(e.currentTarget.value) })}
                          />
                          <span class="subtitle-config__value">{subStyle().height}px</span>
                        </div>
                      </div>
                      <div class="subtitle-config__row">
                        <span class="subtitle-config__label">Cor</span>
                        <div class="subtitle-config__options">
                          <For each={SUB_COLORS}>
                            {(c) => (
                              <button
                                type="button"
                                class="subtitle-config__btn subtitle-config__color nav-item focusable"
                                classList={{ "is-active": subStyle().color.toLowerCase() === c.value }}
                                title={c.name}
                                aria-label={c.name}
                                onClick={() => setSubStyle({ ...subStyle(), color: c.value })}
                              >
                                <span class="subtitle-config__swatch" style={{ background: c.value }} />
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                      <div class="subtitle-config__row">
                        <span class="subtitle-config__label">Fundo</span>
                        <div class="subtitle-config__options">
                          <For
                            each={[
                              { value: "transparent" as const, label: "Sem fundo" },
                              { value: "rgba(0, 0, 0, 0.55)" as const, label: "Escuro" },
                              { value: "rgba(0, 0, 0, 0.9)" as const, label: "Preto" },
                            ]}
                          >
                            {(opt) => (
                              <button
                                type="button"
                                class="subtitle-config__btn nav-item focusable"
                                classList={{ "is-active": subStyle().background === opt.value }}
                                onClick={() => setSubStyle({ ...subStyle(), background: opt.value })}
                              >
                                {opt.label}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                      <div class="subtitle-config__row">
                        <span class="subtitle-config__label">Contorno</span>
                        <div class="subtitle-config__options">
                          <button
                            type="button"
                            class="subtitle-config__btn nav-item focusable"
                            classList={{ "is-active": subStyle().shadow }}
                            onClick={() => setSubStyle({ ...subStyle(), shadow: !subStyle().shadow })}
                          >
                            {subStyle().shadow ? "Ativado" : "Desativado"}
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        class="subtitle-config__reset"
                        onClick={() => setSubStyle({ ...DEFAULT_SUB_STYLE })}
                      >
                        Restaurar padrão
                      </button>
                    </div>
                  </Show>
                </div>
              </Show>
            </div>

            <div class="player-popover-wrap">
              <button
                type="button"
                class="player-ctrl nav-item focusable"
                data-label="Velocidade"
                aria-label="Velocidade de reprodução"
                aria-expanded={openPopover() === "speed"}
                onClick={() => togglePopover("speed")}
              >
                <SpeedIcon size={22} />
              </button>

              <Show when={openPopover() === "speed"}>
                <div class="player-popover pv-speed" role="dialog" aria-label="Velocidade de reprodução">
                  <span class="player-popover__title">Velocidade</span>
                  <div class="pv-stops">
                    <For each={SPEEDS}>
                      {(rate) => (
                        <button type="button" class="nav-item focusable" aria-pressed={speed() === rate} onClick={() => applySpeed(rate)}>
                          <i />
                          {rate === 1 ? "1x Normal" : `${rate}x`}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </div>

            <button
              type="button"
              class="player-ctrl nav-item focusable"
              aria-label={coverMode() ? "Ajustar vídeo à tela" : "Cortar vídeo para tela cheia"}
              aria-pressed={coverMode()}
              onClick={() => setCoverMode((v) => !v)}
            >
              <AspectRatioIcon size={22} />
            </button>

            <button
              type="button"
              class="player-ctrl nav-item focusable"
              aria-label={fullscreen() ? "Sair da tela cheia" : "Tela cheia"}
              onClick={toggleFullscreen}
            >
              <Show when={fullscreen()} fallback={<FullscreenIcon size={22} />}>
                <FullscreenExitIcon size={22} />
              </Show>
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
