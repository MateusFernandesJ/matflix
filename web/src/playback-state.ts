export type PlaybackMediaType = "movie" | "series" | "anime";

export type PlaybackUnitIdentity = {
  mediaType: PlaybackMediaType;
  id: number;
  season: number;
  episode: number;
};

export type PlaybackStartMode = "resume" | "beginning";

export type StreamTransitionKind = "initial" | "quality_switch" | "episode_change";

export type StreamTransitionPlan = {
  kind: StreamTransitionKind;
  pendingResumeSeconds: number | null;
  resetTimeToZero: boolean;
  clearEndedState: boolean;
};

export function samePlaybackUnit(
  a: PlaybackUnitIdentity | null | undefined,
  b: PlaybackUnitIdentity | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.mediaType === b.mediaType &&
    a.id === b.id &&
    a.season === b.season &&
    a.episode === b.episode
  );
}

export function playbackUnitKey(unit: PlaybackUnitIdentity): string {
  return `${unit.mediaType}:${unit.id}:${unit.season}:${unit.episode}`;
}

export function shouldPlayBrandIntro(params: {
  planKind: StreamTransitionKind;
  unit: PlaybackUnitIdentity;
  lastIntroUnitKey: string;
}): boolean {
  if (params.planKind === "quality_switch") return false;
  return playbackUnitKey(params.unit) !== params.lastIntroUnitKey;
}

/**
 * Limits the cache availability lookup timeout while the brand intro is active
 * so a slow metadata lookup cannot steal too much of the 4s pre-buffer window.
 */
export function effectiveCacheLookupTimeoutMs(
  configuredMs: number,
  introActive: boolean,
): number {
  if (!introActive) return configuredMs;
  return Math.min(configuredMs, 600);
}

/**
 * Adds a W3C media fragment (`#t=<seconds>`) for progressive resume playback so
 * the browser fetches bytes near the resume point during the intro instead of
 * downloading from 00:00 and discarding them after `loadedmetadata`.
 * RFC 3986 ensures fragments are never transmitted over HTTP.
 */
export function appendMediaFragmentStart(
  url: string,
  startSeconds: number | null | undefined,
): string {
  if (
    !url ||
    url.includes("#") ||
    typeof startSeconds !== "number" ||
    !Number.isFinite(startSeconds) ||
    startSeconds <= 5
  ) {
    return url;
  }
  const lower = url.toLowerCase();
  if (lower.includes("/stream/hls/") || lower.includes(".m3u8")) {
    return url;
  }
  return `${url}#t=${Math.floor(startSeconds)}`;
}

export function sanitizeResumeSeconds(
  savedSeconds: number | null | undefined,
  durationSeconds?: number | null,
): number | null {
  if (typeof savedSeconds !== "number" || !Number.isFinite(savedSeconds) || savedSeconds <= 5) {
    return null;
  }
  if (
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0 &&
    savedSeconds >= durationSeconds - 5
  ) {
    return null;
  }
  return savedSeconds;
}

/**
 * Computes how `<Player>` should initialize `pendingResumeSeconds` when the active stream
 * or episode changes:
 * - Changing episode (autoplay or manual switch) NEVER inherits the previous episode's
 *   `currentTime`, and only restores saved progress when `startMode === "resume"`.
 * - Changing stream within the exact same playback unit (quality or DUB/SUB audio switch)
 *   preserves the current playback position.
 */
export function planStreamTransition(params: {
  prevUnit: PlaybackUnitIdentity | null;
  nextUnit: PlaybackUnitIdentity;
  prevStreamIdentity: string;
  nextStreamIdentity: string;
  currentSeconds: number;
  startMode: PlaybackStartMode;
  savedPositionSeconds: number | null;
}): StreamTransitionPlan {
  const {
    prevUnit,
    nextUnit,
    prevStreamIdentity,
    nextStreamIdentity,
    currentSeconds,
    startMode,
    savedPositionSeconds,
  } = params;

  const isSameUnit = samePlaybackUnit(prevUnit, nextUnit);

  if (prevUnit && !isSameUnit) {
    const resume = startMode === "resume" ? sanitizeResumeSeconds(savedPositionSeconds) : null;
    return {
      kind: "episode_change",
      pendingResumeSeconds: resume,
      resetTimeToZero: resume === null,
      clearEndedState: true,
    };
  }

  if (prevUnit && isSameUnit && prevStreamIdentity !== "" && prevStreamIdentity !== nextStreamIdentity) {
    const preserved =
      Number.isFinite(currentSeconds) && currentSeconds > 2 ? currentSeconds : null;
    return {
      kind: "quality_switch",
      pendingResumeSeconds: preserved,
      resetTimeToZero: false,
      clearEndedState: false,
    };
  }

  const resume = startMode === "resume" ? sanitizeResumeSeconds(savedPositionSeconds) : null;
  return {
    kind: "initial",
    pendingResumeSeconds: resume,
    resetTimeToZero: resume === null,
    clearEndedState: true,
  };
}
