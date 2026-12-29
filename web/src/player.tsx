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
import { pushTvBack } from "./tv/remote";
import "./styles/player-v2.css";
import { startWatchLoading, stopWatchLoading, watchLoadingPhase } from "./watch-loader";
import PlayerPanel from "./player-panels";
import {
  AUTO_HIDE_DELAY_MS,
  BRIGHTNESS_DEFAULT,
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  PAUSE_OVERLAY_DELAY_MS,
  PLAYBACK_SPEEDS,
  SEEK_STEP_SECONDS,
  UNLOCK_PROMPT_DELAY_MS,
  VOLUME_STEP,
  brightnessFromRatio,
  brightnessPercent,
  clampBrightness,
  clampVolume,
  classifyPointerGesture,
  computeVerticalDragValue,
  formatClock,
  formatSpeedLabel,
  isDoubleTapMatch,
  isInsideEdgeGuard,
  isPlayerBackKey,
  resolveBackAction,
  volumePercent,
  zoneFromClientX,
  type PointerGestureKind,
  type TouchHudKind,
} from "./player-controls";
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
  CheckIcon,
  ClockIcon,
  RetryIcon,
  SkipNextIcon,
} from "./icons";

type PopoverId = "episodes" | "subtitles" | "speed" | "quality" | null;

type Props = {
  settings: Settings;
  user?: string;
  stream: Stream;
  streams?: Stream[];
  isAnime?: boolean;
  title: string;
  description?: string;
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

const formatTime = formatClock;

type NativeTrack = { enabled?: boolean; mode?: TextTrackMode; language?: string; label?: string };

export function Player(props: Props) {
  let rootEl!: HTMLDivElement;
  let cueStyleEl!: HTMLStyleElement;
  let video!: HTMLVideoElement;
  let introVideo: HTMLVideoElement | undefined;
  let trackEl!: HTMLDivElement;
  let brightTrackEl: HTMLDivElement | undefined;
  let volTrackEl: HTMLDivElement | undefined;
  let playPauseBtn: HTMLButtonElement | undefined;
  let hlsInstance: HlsType | null = null;
  let attachSeq = 0;
  let playbackSeq = 0;
  let hideTimer: number | undefined;
  let pauseOverlayTimer: number | undefined;
  let touchHudTimer: number | undefined;
  let singleTapTimer: number | undefined;
  let endTransitionTimer: number | undefined;
  let retries = 0;
  let failedStreamKeys = new Set<string>();
  let pendingResume: number | null = null;
  let loadedStreamIdentity = "";
  let loadedUnit: PlaybackUnitIdentity | null = null;
  let loadedStreamRef: Stream | null = null;
  let isSourceResetting = false;
  let isScrubbing = false;
  let isBrightDragging = false;
  let isVolDragging = false;
  let pinchStartDist = 0;
  let lastNonZeroVolume = 1;
  let lastFocusedBeforePanel: HTMLElement | null = null;
  let panelBackHandler: (() => boolean) | null = null;
  let feedbackSeq = 0;
  let lastTap = { time: 0, x: 0 };
  let lastTouchEndAt = 0;
  let activeTouch: {
    pointerId: number;
    startX: number;
    startY: number;
    startBrightness: number;
    startVolume: number;
    kind: PointerGestureKind;
  } | null = null;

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
  const [coverMode, setCoverMode] = createSignal(false);
  const [locked, setLocked] = createSignal(false);
  const [brightness, setBrightness] = createSignal(BRIGHTNESS_DEFAULT);
  const [pausedOverlayVisible, setPausedOverlayVisible] = createSignal(false);
  const [touchHud, setTouchHud] = createSignal<{ kind: TouchHudKind; percent: number } | null>(null);
  const [unlockVisible, setUnlockVisible] = createSignal(false);
  const [actionFeedback, setActionFeedback] = createSignal<{
    kind: "rewind" | "forward" | "play" | "pause";
    id: number;
  } | null>(null);
  let unlockTimer: number | undefined;
  const peekUnlock = () => {
    window.clearTimeout(unlockTimer);
    setUnlockVisible(true);
    unlockTimer = window.setTimeout(() => setUnlockVisible(false), UNLOCK_PROMPT_DELAY_MS);
  };
  const showFeedback = (kind: "rewind" | "forward" | "play" | "pause") => {
    setActionFeedback({ kind, id: ++feedbackSeq });
  };
  const flashTouchHud = (kind: TouchHudKind, percent: number, persist = false) => {
    window.clearTimeout(touchHudTimer);
    setTouchHud({ kind, percent });
    if (!persist) {
      touchHudTimer = window.setTimeout(() => setTouchHud(null), 650);
    }
  };
  const clearPauseOverlayTimer = () => {
    window.clearTimeout(pauseOverlayTimer);
    pauseOverlayTimer = undefined;
  };
  const clearPauseOverlay = () => {
    clearPauseOverlayTimer();
    setPausedOverlayVisible(false);
  };
  onCleanup(() => {
    window.clearTimeout(unlockTimer);
    window.clearTimeout(touchHudTimer);
    window.clearTimeout(singleTapTimer);
    clearPauseOverlayTimer();
  });
  const [openPopover, setOpenPopover] = createSignal<PopoverId>(null);
  const [errorMsg, setErrorMsg] = createSignal("");
  const [audioTracksList, setAudioTracksList] = createSignal<string[]>([]);
  const [subTracksList, setSubTracksList] = createSignal<string[]>([]);
  const [audioIndex, setAudioIndex] = createSignal(0);
  const [subIndex, setSubIndex] = createSignal(-1);
  const [skipOp, setSkipOp] = createSignal<{ startTime: number; endTime: number } | null>(null);
  const [wyzieSubs, setWyzieSubs] = createSignal<SubtitleTrack[]>([]);
  const [wyzieStatus, setWyzieStatus] = createSignal("");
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
    () =>
      !locked() &&
      !pausedOverlayVisible() &&
      !(openPopover() !== null && openPopover() !== "speed") &&
      (controlsVisible() || !playing() || Boolean(errorMsg()) || openPopover() !== null),
  );

  const scheduleHide = () => {
    window.clearTimeout(hideTimer);
    setControlsVisible(true);
    if (playing() && openPopover() === null && !errorMsg() && !locked()) {
      hideTimer = window.setTimeout(() => setControlsVisible(false), AUTO_HIDE_DELAY_MS);
    }
  };

  const schedulePauseOverlay = () => {
    clearPauseOverlayTimer();
    pauseOverlayTimer = window.setTimeout(() => {
      pauseOverlayTimer = undefined;
      if (
        !isClosing &&
        !isIntroActive() &&
        !playing() &&
        !locked() &&
        !buffering() &&
        !errorMsg() &&
        openPopover() === null
      ) {
        setPausedOverlayVisible(true);
      }
    }, PAUSE_OVERLAY_DELAY_MS);
  };

  const closePanel = () => {
    setOpenPopover(null);
    const restore = lastFocusedBeforePanel;
    lastFocusedBeforePanel = null;
    queueMicrotask(() => {
      if (restore && document.contains(restore)) {
        restore.focus({ preventScroll: true });
      } else {
        playPauseBtn?.focus({ preventScroll: true });
      }
    });
    scheduleHide();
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

  const setBrightnessValue = (value: number, showHud = false) => {
    const next = clampBrightness(value);
    setBrightness(next);
    if (showHud) flashTouchHud("brightness", brightnessPercent(next), true);
  };

  const setVolumeValue = (value: number, showHud = false) => {
    if (!video) return;
    const next = clampVolume(value);
    video.volume = next;
    video.muted = next === 0;
    setVolume(next);
    setMuted(next === 0);
    if (next > 0) lastNonZeroVolume = next;
    if (showHud) flashTouchHud("volume", volumePercent(next, next === 0), true);
  };

  const setBrightnessToClientY = (clientY: number) => {
    if (!brightTrackEl) return;
    const rect = brightTrackEl.getBoundingClientRect();
    const ratio = (rect.bottom - clientY) / rect.height;
    setBrightnessValue(brightnessFromRatio(ratio));
    scheduleHide();
  };

  // Opening a panel pauses playback; closing resumes only if it was playing beforehand.
  const panelKind = createMemo(() => {
    const p = openPopover();
    return p === "episodes" || p === "subtitles" || p === "speed" || p === "quality" ? p : null;
  });
  let resumeAfterPanel = false;
  createEffect(
    on(
      () => panelKind() !== null,
      (open) => {
        if (!video) return;
        if (open) {
          clearPauseOverlay();
          resumeAfterPanel = !video.paused;
          if (resumeAfterPanel) pauseVideo();
        } else if (resumeAfterPanel) {
          resumeAfterPanel = false;
          resetPlaybackIntent();
          playVideo();
        } else if (!playing() && !locked() && !errorMsg()) {
          schedulePauseOverlay();
        }
      },
      { defer: true },
    ),
  );

  createEffect(() => {
    if (errorMsg()) {
      clearPauseOverlay();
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
    clearPauseOverlay();
    scheduleHide();
    if (video.paused || video.ended) {
      resetPlaybackIntent();
      setErrorMsg("");
      showFeedback("play");
      playVideo();
    } else {
      showFeedback("pause");
      pauseVideo();
      schedulePauseOverlay();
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
    clearPauseOverlay();
    const base = Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : current();
    seekTo(base + delta);
    showFeedback(delta < 0 ? "rewind" : "forward");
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
    const ratio = (rect.bottom - clientY) / rect.height;
    setVolumeValue(ratio);
    scheduleHide();
  };

  const toggleMute = () => {
    if (!video) return;
    const shouldUnmute = muted() || volume() === 0;
    if (shouldUnmute) {
      const target = lastNonZeroVolume > 0 ? lastNonZeroVolume : 0.8;
      video.volume = target;
      video.muted = false;
      setVolume(target);
      setMuted(false);
    } else {
      if (volume() > 0) lastNonZeroVolume = volume();
      video.muted = true;
      setMuted(true);
    }
    scheduleHide();
  };

  const applySpeed = (rate: number) => {
    if (!video) return;
    video.playbackRate = rate;
    video.defaultPlaybackRate = rate;
    setSpeed(rate);
    closePanel();
  };

  const selectAudio = (idx: number) => {
    const aTracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<NativeTrack> }).audioTracks;
    if (aTracks) {
      for (let i = 0; i < aTracks.length; i += 1) {
        aTracks[i].enabled = i === idx;
      }
    }
    setAudioIndex(idx);
    closePanel();
  };

  const selectSubtitle = (idx: number) => {
    const tTracks = video?.textTracks;
    if (tTracks) {
      for (let i = 0; i < tTracks.length; i += 1) {
        tTracks[i].mode = i === idx ? "showing" : "disabled";
      }
    }
    setSubIndex(idx);
    closePanel();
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
    if (openPopover() === id) {
      closePanel();
      return;
    }
    lastFocusedBeforePanel = document.activeElement as HTMLElement | null;
    clearPauseOverlay();
    setOpenPopover(id);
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
    playPauseBtn?.focus({ preventScroll: true });

    const handleBackRequest = (): boolean => {
      const action = resolveBackAction({
        hasOpenPanel: openPopover() !== null,
        pausedOverlayVisible: pausedOverlayVisible(),
        locked: locked(),
      });
      if (action === "close-panel") {
        if (panelBackHandler?.()) return true;
        closePanel();
        return true;
      }
      if (action === "peek-unlock") {
        peekUnlock();
        return true;
      }
      if (action === "dismiss-paused") {
        clearPauseOverlay();
        scheduleHide();
        if (!playing()) schedulePauseOverlay();
        return true;
      }
      return false;
    };

    const removeTvBack = pushTvBack(() => {
      if (!handleBackRequest()) props.onClose();
    });

    const onHardwareBack = (e: Event) => {
      if (handleBackRequest()) {
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("msflix:hardware-back", onHardwareBack, true);

    const touchDistance = (touches: TouchList) => {
      if (touches.length < 2) return 0;
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.hypot(dx, dy);
    };
    const onTouchStart = (e: TouchEvent) => {
      if (locked()) return;
      if (e.touches.length === 2) {
        activeTouch = null;
        window.clearTimeout(singleTapTimer);
        pinchStartDist = touchDistance(e.touches);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (locked() || e.touches.length !== 2 || pinchStartDist <= 0) return;
      const ratio = touchDistance(e.touches) / pinchStartDist;
      if (ratio > 1.15) setCoverMode(true);
      else if (ratio < 0.85) setCoverMode(false);
    };
    const onTouchEnd = () => {
      pinchStartDist = 0;
    };
    rootEl.addEventListener("touchstart", onTouchStart, { passive: true });
    rootEl.addEventListener("touchmove", onTouchMove, { passive: true });
    rootEl.addEventListener("touchend", onTouchEnd, { passive: true });
    rootEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element };
      setFullscreen(Boolean(document.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isPlayerBackKey(e.key, e.keyCode)) {
        e.preventDefault();
        e.stopPropagation();
        if (!handleBackRequest()) props.onClose();
        return;
      }

      if (locked()) {
        const target = e.target as HTMLElement | null;
        if (target?.closest(".pv-lock__btn") && (e.key === "Enter" || e.key === " ")) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        peekUnlock();
        return;
      }

      if (isIntroActive()) return;

      const wasHidden = !showChrome();
      scheduleHide();

      if (pausedOverlayVisible() && openPopover() === null) {
        if (e.key === " " || e.key === "k" || e.key === "K") {
          e.preventDefault();
          togglePlay();
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          clearPauseOverlay();
          scheduleHide();
          return;
        }
      }

      if (tvMode() && wasHidden && openPopover() === null && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        playPauseBtn?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        void toggleFullscreen();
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
        seekBy(-SEEK_STEP_SECONDS);
        return;
      }
      if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        seekBy(SEEK_STEP_SECONDS);
        return;
      }
      if ((e.key === "s" || e.key === "S") && showSkipOp()) {
        e.preventDefault();
        handleSkipOpening();
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      if (active === trackEl && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.key === "ArrowRight" ? SEEK_STEP_SECONDS : -SEEK_STEP_SECONDS);
        return;
      }

      if (!tvMode() && openPopover() === null) {
        const onSlider = Boolean(active?.closest("[role='slider']"));
        if (!onSlider && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
          e.preventDefault();
          seekBy(e.key === "ArrowRight" ? SEEK_STEP_SECONDS : -SEEK_STEP_SECONDS);
          return;
        }
        if (!onSlider && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
          e.preventDefault();
          const base = muted() ? 0 : volume();
          const next = base + (e.key === "ArrowUp" ? VOLUME_STEP : -VOLUME_STEP);
          setVolumeValue(next);
          flashTouchHud("volume", volumePercent(clampVolume(next), clampVolume(next) === 0));
          return;
        }
      }

      if (e.key === " " && active?.tagName !== "BUTTON" && openPopover() === null) {
        e.preventDefault();
        togglePlay();
      }
    };

    const onPointerUp = () => {
      isScrubbing = false;
      isBrightDragging = false;
      isVolDragging = false;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (isScrubbing) seekToClientX(e.clientX);
      if (isBrightDragging) setBrightnessToClientY(e.clientY);
      if (isVolDragging) setVolToClientY(e.clientY);
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("pointermove", onPointerMove);

    const onExitCache = () => {
      triggerExitSaveAndFill(true);
    };
    window.addEventListener("beforeunload", onExitCache);
    window.addEventListener("pagehide", onExitCache);

    onCleanup(() => {
      isClosing = true;
      removeTvBack();
      window.removeEventListener("msflix:hardware-back", onHardwareBack, true);
      triggerExitSaveAndFill(true);
      releaseIntroVideo();
      subsController?.abort();
      onExitCache();
      cacheLookupAbort?.abort();
      cacheLookupAbort = undefined;
      setCacheStatus("off");
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
      window.clearTimeout(hideTimer);
      window.clearTimeout(singleTapTimer);
      window.clearTimeout(endTransitionTimer);
      clearPauseOverlayTimer();
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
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

  // In TV mode, focus Play/Pause as soon as the center controls finish mounting after buffering.
  createEffect(() => {
    if (!tvMode() || buffering() || errorMsg() || props.switchingEpisode || locked() || openPopover() !== null) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !rootEl?.contains(active)) {
        playPauseBtn?.focus({ preventScroll: true });
      }
    });
  });

  const isSeries = createMemo(() => (props.episodes?.length ?? 0) > 0 || (props.seasons?.length ?? 0) > 0);
  const currentEpisode = createMemo(() =>
    (props.episodes ?? []).find((e) => e.episodeNumber === props.currentEpisodeNumber) ?? null,
  );
  const headerTitle = createMemo(() => {
    const ep = currentEpisode();
    if (isSeries() && ep?.name) return `"${ep.name}"`;
    return props.title;
  });
  const bufferingSubLabel = createMemo(() => {
    const ep = currentEpisode();
    if (isSeries() && ep) {
      const s = props.seasonNumber ?? ep.seasonNumber ?? 1;
      return `T${s}:E${ep.episodeNumber} "${ep.name}"`;
    }
    return props.subtitle || "Filme Completo";
  });
  const pausedSeasonLabel = createMemo(() => {
    if (!isSeries()) return "";
    return `Temporada ${props.seasonNumber ?? currentEpisode()?.seasonNumber ?? 1}`;
  });
  const pausedEpLabel = createMemo(() => {
    const ep = currentEpisode();
    if (isSeries() && ep) return `Episódio ${ep.episodeNumber}: ${ep.name}`;
    return "Filme Completo";
  });
  const pausedDescription = createMemo(() => currentEpisode()?.overview || props.description || "");
  const effectiveVolume = () => (muted() ? 0 : volume());
  const animeAudioStreams = createMemo(() =>
    (props.streams || []).filter((stream) => stream.kind === "dub" || stream.kind === "sub"),
  );

  const onStagePointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (locked()) return;
    if (e.pointerType !== "touch") return;
    if (!e.isPrimary || pinchStartDist > 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (isInsideEdgeGuard(e.clientX, e.clientY, rect.left, rect.top, rect.width, rect.height)) return;
    activeTouch = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startBrightness: brightness(),
      startVolume: effectiveVolume(),
      kind: "pending",
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const onStagePointerMove = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!activeTouch || activeTouch.pointerId !== e.pointerId) return;
    if (pinchStartDist > 0) {
      activeTouch = null;
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - activeTouch.startX;
    const dy = e.clientY - activeTouch.startY;
    if (activeTouch.kind === "pending") {
      const nextKind = classifyPointerGesture({
        dx,
        dy,
        startX: activeTouch.startX,
        rectLeft: rect.left,
        rectWidth: rect.width,
      });
      if (nextKind === "pending") return;
      if (nextKind === "ignore") {
        activeTouch = null;
        return;
      }
      activeTouch.kind = nextKind;
      window.clearTimeout(singleTapTimer);
    }
    if (activeTouch.kind === "brightness") {
      const next = computeVerticalDragValue({
        startValue: activeTouch.startBrightness,
        deltaY: dy,
        height: rect.height,
        min: BRIGHTNESS_MIN,
        max: BRIGHTNESS_MAX,
      });
      setBrightnessValue(next, true);
    } else if (activeTouch.kind === "volume") {
      const next = computeVerticalDragValue({
        startValue: activeTouch.startVolume,
        deltaY: dy,
        height: rect.height,
        min: 0,
        max: 1,
      });
      setVolumeValue(next, true);
    }
  };

  const onStagePointerEnd = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!activeTouch || activeTouch.pointerId !== e.pointerId) return;
    lastTouchEndAt = Date.now();
    const finished = activeTouch;
    activeTouch = null;
    if (finished.kind === "brightness" || finished.kind === "volume") {
      window.clearTimeout(touchHudTimer);
      touchHudTimer = window.setTimeout(() => setTouchHud(null), 480);
      return;
    }
    if (finished.kind !== "pending" || pinchStartDist > 0) return;

    const now = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    const zone = zoneFromClientX(e.clientX, rect.left, rect.width);
    if (
      zone !== "center" &&
      isDoubleTapMatch({
        now,
        lastTime: lastTap.time,
        x: e.clientX,
        lastX: lastTap.x,
      })
    ) {
      window.clearTimeout(singleTapTimer);
      lastTap = { time: 0, x: 0 };
      seekBy(zone === "left" ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS);
      return;
    }

    lastTap = { time: now, x: e.clientX };
    window.clearTimeout(singleTapTimer);
    singleTapTimer = window.setTimeout(() => {
      if (openPopover() !== null) {
        closePanel();
        return;
      }
      if (!controlsVisible()) {
        setControlsVisible(true);
        scheduleHide();
      } else if (playing()) {
        window.clearTimeout(hideTimer);
        setControlsVisible(false);
      } else {
        setControlsVisible(true);
      }
    }, 240);
  };

  const onStageClick = (e: MouseEvent) => {
    if (locked()) {
      peekUnlock();
      return;
    }
    if (openPopover() !== null) {
      closePanel();
      return;
    }
    if ((e as PointerEvent).pointerType === "touch" || Date.now() - lastTouchEndAt < 500) return;
    if (!controlsVisible()) {
      setControlsVisible(true);
      scheduleHide();
      return;
    }
    window.clearTimeout(singleTapTimer);
    singleTapTimer = window.setTimeout(() => {
      togglePlay();
    }, 220);
  };

  const onStageDoubleClick = (e: MouseEvent & { currentTarget: HTMLDivElement }) => {
    if (locked() || openPopover() !== null) return;
    window.clearTimeout(singleTapTimer);
    const rect = e.currentTarget.getBoundingClientRect();
    const zone = zoneFromClientX(e.clientX, rect.left, rect.width);
    if (zone === "left") seekBy(-SEEK_STEP_SECONDS);
    else if (zone === "right") seekBy(SEEK_STEP_SECONDS);
    else void toggleFullscreen();
  };

  return (
    <div
      ref={rootEl}
      class="cinema-player cinema-player--v2"
      classList={{
        "cinema-player--locked": locked(),
        "cinema-player--idle": !showChrome() && !pausedOverlayVisible() && !locked() && openPopover() === null,
        "cinema-player--finishing": endTransition() === "film",
        "is-touch-hud-left": touchHud()?.kind === "brightness",
        "is-touch-hud-right": touchHud()?.kind === "volume",
      }}
      role="region"
      aria-label={`Player: ${props.title}`}
      onMouseMove={() => {
        if (!locked() && !pausedOverlayVisible()) scheduleHide();
      }}
      data-lenis-prevent
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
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
          clearPauseOverlay();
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
          clearPauseOverlay();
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
            if (!isSourceResetting && !locked() && openPopover() === null && !errorMsg()) {
              schedulePauseOverlay();
            }
          }
        }}
        onEnded={() => {
          if (isSourceResetting || isClosing) return;
          clearPauseOverlay();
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
            setEndingSoon(d > 20 && remaining > 0.5 && remaining <= 10);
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

      {/* Brand Intro */}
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

      {/* Brightness Dim Overlay */}
      <div class="pv-dim" style={{ opacity: 1 - brightness() }} aria-hidden="true" />

      {/* Gesture & Pointer Hit Surface */}
      <div
        class="pv-stage-hit"
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerEnd}
        onPointerCancel={onStagePointerEnd}
        onClick={onStageClick}
        onDblClick={onStageDoubleClick}
      />

      {/* Directional Top & Bottom Scrims */}
      <div class="cinema-player__scrim-top" classList={{ "is-hidden": !showChrome() }} aria-hidden="true" />
      <div class="cinema-player__scrim-bottom" classList={{ "is-hidden": !showChrome() }} aria-hidden="true" />

      {/* Ending Soon / Finish Transitions */}
      <Show when={endingSoon() && !endTransition() && !locked() && !pausedOverlayVisible() && openPopover() === null && !errorMsg()}>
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

      {/* Action Feedback Pills (-10s / +10s / Play / Pause) */}
      <Show when={actionFeedback()} keyed>
        {(fb) => (
          <div
            class="pv-seek-feedback"
            classList={{
              "is-left": fb.kind === "rewind",
              "is-right": fb.kind === "forward",
              "is-center": fb.kind === "play" || fb.kind === "pause",
            }}
            aria-hidden="true"
            onAnimationEnd={() => {
              if (actionFeedback()?.id === fb.id) setActionFeedback(null);
            }}
          >
            <Show when={fb.kind === "rewind"}>
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8zm-1.1 11h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z" />
              </svg>
              <span>-10s</span>
            </Show>
            <Show when={fb.kind === "forward"}>
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M18 13c0 3.31-2.69 6-6 6s-6-2.69-6-6 2.69-6 6-6v4l5-5-5-5v4c-4.42 0-8 3.58-8 8s3.58 8 8 8 8-3.58 8-8h-2zm-7.1 3h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z" />
              </svg>
              <span>+10s</span>
            </Show>
            <Show when={fb.kind === "play"}>
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
            </Show>
            <Show when={fb.kind === "pause"}>
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
              </svg>
            </Show>
          </div>
        )}
      </Show>

      {/* Touch Vertical Drag HUD (Brightness / Volume) */}
      <Show when={touchHud()}>
        {(hud) => (
          <div
            class="pv-gesture-hud"
            classList={{ "is-left": hud().kind === "brightness", "is-right": hud().kind === "volume" }}
            role="status"
            aria-live="polite"
          >
            <Show
              when={hud().kind === "brightness"}
              fallback={
                <Show
                  when={hud().percent > 0}
                  fallback={
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a9 9 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" />
                    </svg>
                  }
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                  </svg>
                </Show>
              }
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M6.76 4.84 4.96 3.05 3.55 4.46l1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7 1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91 1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z" />
              </svg>
            </Show>
            <div class="pv-gesture-hud__track">
              <div class="pv-gesture-hud__fill" style={{ height: `${hud().percent}%` }} />
            </div>
            <span class="pv-gesture-hud__val">{hud().percent}%</span>
          </div>
        )}
      </Show>

      {/* Top Player Header */}
      <header class="pv-top" classList={{ "is-hidden": !showChrome() }}>
        <div class="pv-top__brand">
          <Show
            when={props.onGoHome}
            fallback={<img src="/icon.svg" alt="SAMFLIX" class="pv-brand-logo" />}
          >
            <button
              type="button"
              class="pv-brand-btn"
              aria-label="Ir para início"
              onClick={() => props.onGoHome?.()}
            >
              <img src="/icon.svg" alt="SAMFLIX" class="pv-brand-logo" />
            </button>
          </Show>
          <span class="pv-top__title">{headerTitle()}</span>
        </div>

        <div class="pv-top__actions">
          <Show when={!tvMode()}>
            <button
              type="button"
              class="pv-icon-btn"
              aria-label={coverMode() ? "Ajustar vídeo à tela" : "Preencher tela"}
              aria-pressed={coverMode()}
              onClick={() => setCoverMode((v) => !v)}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M19 12h-2v3h-3v2h5v-5zM7 9h3V7H5v5h2V9zm14-6H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16.01H3V4.99h18v14.02z" />
              </svg>
            </button>
          </Show>

          <button
            type="button"
            class="pv-icon-btn"
            aria-label="Bloquear tela"
            onClick={() => {
              clearPauseOverlay();
              setOpenPopover(null);
              setLocked(true);
              peekUnlock();
            }}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z" />
            </svg>
          </button>

          <Show when={!tvMode()}>
            <button
              type="button"
              class="pv-icon-btn"
              aria-label={fullscreen() ? "Sair da tela cheia" : "Tela cheia"}
              onClick={() => void toggleFullscreen()}
            >
              <Show
                when={fullscreen()}
                fallback={
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
                  </svg>
                }
              >
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" />
                </svg>
              </Show>
            </button>
          </Show>

          <button
            type="button"
            class="pv-icon-btn"
            aria-label="Fechar player"
            onClick={() => props.onClose()}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>
      </header>

      {/* Center Controls + Brightness & Volume Sliders */}
      <main class="pv-center-row" classList={{ "is-hidden": !showChrome() }}>
        <Show when={errorMsg()}>
          <div class="pv-error" role="alert">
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

        <Show when={!errorMsg() && !buffering() && !props.switchingEpisode}>
          {/* Vertical Brightness Slider */}
          <div class="pv-side-slider">
            <span class="pv-side-slider__icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M6.76 4.84 4.96 3.05 3.55 4.46l1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7 1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91 1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z" />
              </svg>
            </span>
            <div
              ref={brightTrackEl}
              role="slider"
              tabindex={tvMode() ? -1 : 0}
              class="pv-side-track"
              aria-label="Brilho da tela"
              aria-orientation="vertical"
              aria-valuemin={Math.round(BRIGHTNESS_MIN * 100)}
              aria-valuemax={Math.round(BRIGHTNESS_MAX * 100)}
              aria-valuenow={Math.round(brightness() * 100)}
              onPointerDown={(e) => {
                e.stopPropagation();
                isBrightDragging = true;
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                setBrightnessToClientY(e.clientY);
              }}
              onKeyDown={(e) => {
                let next = brightness();
                if (e.key === "ArrowUp" || e.key === "ArrowRight") next += 0.08;
                else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next -= 0.08;
                else if (e.key === "Home") next = BRIGHTNESS_MIN;
                else if (e.key === "End") next = BRIGHTNESS_MAX;
                else return;
                e.preventDefault();
                e.stopPropagation();
                setBrightnessValue(next);
              }}
            >
              <div class="pv-side-track__fill" style={{ height: `${brightnessPercent(brightness())}%` }} />
            </div>
          </div>

          {/* Rewind 10s / Play-Pause / Forward 10s */}
          <div class="pv-transport">
            <button
              type="button"
              class="pv-skip-btn"
              aria-label="Voltar 10 segundos"
              onClick={() => seekBy(-SEEK_STEP_SECONDS)}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8zm-1.1 11h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z" />
              </svg>
            </button>

            <button
              ref={playPauseBtn}
              type="button"
              class="pv-play-btn"
              data-tv-autofocus
              aria-label={playing() ? "Pausar" : "Reproduzir"}
              onClick={(e) => {
                e.stopPropagation();
                togglePlay();
              }}
            >
              <Show
                when={playing()}
                fallback={
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                }
              >
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                </svg>
              </Show>
            </button>

            <button
              type="button"
              class="pv-skip-btn"
              aria-label="Avançar 10 segundos"
              onClick={() => seekBy(SEEK_STEP_SECONDS)}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M18 13c0 3.31-2.69 6-6 6s-6-2.69-6-6 2.69-6 6-6v4l5-5-5-5v4c-4.42 0-8 3.58-8 8s3.58 8 8 8 8-3.58 8-8h-2zm-7.1 3h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z" />
              </svg>
            </button>
          </div>

          {/* Vertical Volume Slider */}
          <div class="pv-side-slider">
            <button
              type="button"
              class="pv-side-slider__icon"
              aria-label={muted() || volume() === 0 ? "Restaurar áudio" : "Silenciar áudio"}
              aria-pressed={muted() || volume() === 0}
              onClick={toggleMute}
            >
              <Show
                when={!muted() && volume() > 0}
                fallback={
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a9 9 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" />
                  </svg>
                }
              >
                <Show
                  when={volume() >= 0.5}
                  fallback={
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M18.5 12A4.5 4.5 0 0 0 16 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z" />
                    </svg>
                  }
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                  </svg>
                </Show>
              </Show>
            </button>
            <div
              ref={volTrackEl}
              role="slider"
              tabindex={tvMode() ? -1 : 0}
              class="pv-side-track"
              aria-label="Volume do áudio"
              aria-orientation="vertical"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={volumePercent(volume(), muted())}
              onPointerDown={(e) => {
                e.stopPropagation();
                isVolDragging = true;
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                setVolToClientY(e.clientY);
              }}
              onKeyDown={(e) => {
                let next = effectiveVolume();
                if (e.key === "ArrowUp" || e.key === "ArrowRight") next += VOLUME_STEP;
                else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next -= VOLUME_STEP;
                else if (e.key === "Home") next = 0;
                else if (e.key === "End") next = 1;
                else return;
                e.preventDefault();
                e.stopPropagation();
                setVolumeValue(next);
              }}
            >
              <div class="pv-side-track__fill" style={{ height: `${volumePercent(volume(), muted())}%` }} />
            </div>
          </div>
        </Show>
      </main>

      {/* Skip Opening (Anime) */}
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

      {/* Bottom Progress Scrubber & Action Bar */}
      <footer class="pv-bottom" classList={{ "is-hidden": !showChrome() }}>
        <div class="pv-scrubber-row">
          <span class="pv-time">{formatTime(current())}</span>
          <div
            ref={trackEl}
            role="slider"
            tabindex="0"
            class="player-track"
            aria-label="Progresso da reprodução"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progressRatio() * 100)}
            onPointerDown={(e) => {
              e.stopPropagation();
              isScrubbing = true;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // ignore
              }
              seekToClientX(e.clientX);
            }}
          >
            <div class="player-track__bg">
              <div class="player-track__buffer" style={{ transform: `scaleX(${buffered()})` }} />
              <div class="player-track__fill" style={{ transform: `scaleX(${progressRatio()})` }} />
            </div>
            <span
              class="player-track__thumb"
              style={{ left: `${progressRatio() * 100}%` }}
              aria-hidden="true"
            />
          </div>
          <span class="pv-time pv-time--end">{formatTime(duration())}</span>
        </div>

        <div class="pv-bottom-actions" data-tv-row>
          <button
            type="button"
            class="pv-action-btn"
            aria-label={`Velocidade de reprodução (${speed()}x)`}
            aria-expanded={openPopover() === "speed"}
            onClick={() => togglePopover("speed")}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="m20.38 8.57-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z" />
            </svg>
            <span>Velocidade ({speed()}x)</span>
          </button>

          <Show when={(props.episodes || []).length > 0}>
            <button
              type="button"
              class="pv-action-btn"
              aria-expanded={openPopover() === "episodes"}
              onClick={() => togglePopover("episodes")}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z" />
              </svg>
              <span>Episódios</span>
            </button>
          </Show>

          <button
            type="button"
            class="pv-action-btn"
            aria-expanded={openPopover() === "subtitles"}
            onClick={() => {
              syncTracks();
              togglePopover("subtitles");
            }}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z" />
            </svg>
            <span>Áudio e legendas</span>
          </button>

          <Show when={!props.isAnime && (props.streams || []).length > 1}>
            <button
              type="button"
              class="pv-action-btn"
              aria-expanded={openPopover() === "quality"}
              onClick={() => togglePopover("quality")}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M11.99 18.54 4.62 12.81 3 14.07l9 7 9-7-1.63-1.27-7.38 5.74zM12 16l7.36-5.73L21 9l-9-7-9 7 1.63 1.27L12 16z" />
              </svg>
              <span>Fontes</span>
            </button>
          </Show>

          <Show when={nextEpisode()}>
            {(next) => (
              <button
                type="button"
                class="pv-action-btn"
                onClick={() => {
                  setOpenPopover(null);
                  requestEpisodeSwitch(next());
                }}
              >
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="m6 18 8.5-6L6 6v12zM16 6v12h2V6h-2z" />
                </svg>
                <span>Próximo ep.</span>
              </button>
            )}
          </Show>
        </div>
      </footer>

      {/* Buffering / Loading Overlay */}
      <Show when={!errorMsg() && (buffering() || props.switchingEpisode) && !showIntroOverlay()}>
        <div class="pv-buffering" role="status" aria-live="polite" aria-label="Carregando reprodução">
          <div class="pv-buffering__meta">
            <span class="pv-buffering__series">{props.title}</span>
            <span class="pv-buffering__title">{bufferingSubLabel()}</span>
          </div>
          <div class="pv-buffering__spinner-wrap">
            <svg class="pv-spinner" viewBox="0 0 48 48" fill="none" aria-hidden="true">
              <circle cx="24" cy="24" r="20" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-dasharray="90 150" />
            </svg>
          </div>
          <div aria-hidden="true" />
        </div>
      </Show>

      {/* Paused Idle Overlay (5s after pause) */}
      <Show when={pausedOverlayVisible() && !locked() && openPopover() === null && !errorMsg()}>
        <div
          class="pv-paused"
          role="dialog"
          aria-label="Reprodução pausada"
          onClick={() => {
            clearPauseOverlay();
            scheduleHide();
            if (!playing()) schedulePauseOverlay();
          }}
        >
          <div class="pv-paused__meta">
            <span>Você está assistindo</span>
            <span>Pausado</span>
          </div>
          <h2 class="pv-paused__title">{props.title}</h2>
          <Show when={pausedSeasonLabel()}>
            <span class="pv-paused__season">{pausedSeasonLabel()}</span>
          </Show>
          <div class="pv-paused__ep-block">
            <span class="pv-paused__ep-title">{pausedEpLabel()}</span>
            <Show when={pausedDescription()}>
              <p class="pv-paused__desc">{pausedDescription()}</p>
            </Show>
            <span class="pv-paused__resume-hint">
              {tvMode() ? "Pressione OK ou Play para continuar" : "Toque ou clique para continuar"}
            </span>
          </div>
        </div>
      </Show>

      {/* Screen Locked Overlay */}
      <Show when={locked()}>
        <div
          class="pv-lock"
          role="dialog"
          aria-label="Tela bloqueada"
          onClick={(e) => {
            e.stopPropagation();
            if (unlockVisible()) {
              window.clearTimeout(unlockTimer);
              setUnlockVisible(false);
            } else {
              peekUnlock();
            }
          }}
        >
          <Show when={unlockVisible()}>
            <div class="pv-lock__prompt">
              <button
                type="button"
                class="pv-lock__btn"
                data-tv-autofocus
                onClick={(e) => {
                  e.stopPropagation();
                  window.clearTimeout(unlockTimer);
                  setLocked(false);
                  setUnlockVisible(false);
                  scheduleHide();
                  if (!playing()) schedulePauseOverlay();
                  queueMicrotask(() => playPauseBtn?.focus({ preventScroll: true }));
                }}
              >
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z" />
                </svg>
                <span>Desbloquear tela?</span>
              </button>
              <span class="pv-lock__title">Tela bloqueada</span>
              <span class="pv-lock__hint">Toque para desbloquear</span>
            </div>
          </Show>
        </div>
      </Show>

      {/* Unified Overlays (Episodes / Audio & Subtitles / Speed / Sources) */}
      <Show when={panelKind()} keyed>
        {(kind) => (
          <PlayerPanel
            kind={kind}
            onClose={closePanel}
            seasons={props.seasons ?? []}
            season={props.seasonNumber ?? 1}
            episode={props.currentEpisodeNumber}
            currentProgress={progressRatio()}
            episodes={props.episodes ?? []}
            loadEpisodes={props.loadEpisodes}
            onEpisode={(ep) => {
              closePanel();
              requestEpisodeSwitch(ep);
            }}
            poster={props.posterUrl}
            subs={[
              { label: "Desativadas", active: subIndex() === -1, pick: () => selectSubtitle(-1) },
              ...subtitleItems().map((item, i) => ({
                label: item.label,
                active: subIndex() === i,
                pick: () => selectSubtitle(i),
              })),
            ]}
            subsNote={wyzieStatus() || "Nenhuma legenda disponível"}
            audios={
              animeAudioStreams().length
                ? animeAudioStreams().map((st) => ({
                    label: st.kind === "dub" ? "Dublado PT-BR" : "Legendado Original",
                    active: st.file_name === props.stream.file_name,
                    pick: () => {
                      closePanel();
                      props.onSelectStream?.(st);
                    },
                  }))
                : audioTracksList().map((name, i) => ({
                    label: name,
                    active: audioIndex() === i,
                    pick: () => selectAudio(i),
                  }))
            }
            speeds={PLAYBACK_SPEEDS.map((rate) => ({
              label: formatSpeedLabel(rate),
              value: rate,
              active: speed() === rate,
              pick: () => applySpeed(rate),
            }))}
            activeSpeed={speed()}
            sources={(props.streams ?? []).map((st) => ({
              label: st.quality || "Original",
              hint: bytes(st.size_bytes),
              active: st.file_name === props.stream.file_name,
              pick: () => {
                closePanel();
                props.onSelectStream?.(st);
              },
            }))}
            look={subStyle()}
            colors={SUB_COLORS}
            onLook={(look) => setSubStyle({ ...subStyle(), ...look } as SubtitleStyle)}
            onResetLook={() => setSubStyle({ ...DEFAULT_SUB_STYLE })}
            onRegisterBack={(handler) => {
              panelBackHandler = handler;
            }}
          />
        )}
      </Show>
    </div>
  );
}
