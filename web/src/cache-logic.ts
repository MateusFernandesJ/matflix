/**
 * Pure logic for the hybrid R2 cache player layer.
 *
 * Backend contract (cache endpoints live on the kora VPS, outside this stage):
 * - POST {apiBase}/api/cache/availability
 *   Auth: existing `Authorization: Bearer <apiKey>` (backend maps the token to
 *   the user namespace; the frontend never receives or sends R2 credentials).
 *   Response: `{ hit, segmentDuration?, duration?, hybridUrl?,
 *     segments?: [{ index?, start|startTime, end|endTime, cached?, url? }],
 *     ranges?: [{ start|startTime, end|endTime, startIndex?, endIndex?, url? }] }`
 * - POST {apiBase}/api/cache/fill
 *   Requests asynchronous caching of the next segments (fire-and-forget).
 *   Response: 200/202 accepted.
 *
 * Playback strategy:
 * - HLS: keep the origin playlist (hls.js handles master/variants) and route
 *   only cached fragments to their cache URL. After the cached run, hls.js
 *   automatically continues on origin fragments — no reset, no currentTime loss.
 * - Progressive/MP4: use `hybridUrl` when the backend provides a continuous
 *   cache+origin stream URL for HTMLVideoElement. Without it, play origin
 *   normally and request fill; no custom MediaSource is forced.
 * - Cache miss/error/timeout: immediate origin playback + async fill request.
 */

export const DEFAULT_SEGMENT_DURATION = 6;
export const CACHE_FILL_COUNT = 6;

export type CacheSegment = {
  index: number;
  start: number;
  end: number;
  cached: boolean;
  url: string | null;
  originUrl?: string | null;
};

export type CacheAvailability = {
  hit: boolean;
  segmentDuration: number;
  duration: number | null;
  hybridUrl: string | null;
  segments: CacheSegment[];
};

export type CacheNormalizeOptions = {
  segmentDuration?: number;
  duration?: number | null;
};

export type CachePlaybackOptions = {
  isHls: boolean;
  resumeTime: number;
  segmentDuration?: number;
  allowHlsFragments?: boolean;
};

export type OriginReason =
  | "miss"
  | "unavailable"
  | "anchor-uncached"
  | "anchor-missing"
  | "unsupported"
  | "no-cache-url";

type PlanBase = {
  anchor: number;
  resumeTime: number;
  fillFrom: number;
  fillSegmentDuration: number;
  boundaryTime: number | null;
  cachedIndexes: number[];
  segments: CacheSegment[];
};

export type PlaybackPlan =
  | (PlanBase & { mode: "origin"; reason: OriginReason; hybridUrl: null })
  | (PlanBase & { mode: "hybrid-url"; reason: "hit"; hybridUrl: string })
  | (PlanBase & { mode: "hls-fragments"; reason: "hit"; hybridUrl: null; boundaryTime: number });

export type FillSegment = { index: number; start: number; end: number };
export type FillWindow = {
  fromSegment: number;
  fromTime: number;
  endTime: number;
  segmentDuration: number;
  segments: FillSegment[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = nonEmptyString(record[key]);
    if (value) return value;
  }
  return null;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = positive(record[key]);
    if (value != null) return value;
  }
  return null;
}

function arrayOf(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function normalizeSegment(
  item: unknown,
  fallbackIndex: number,
  segmentDuration: number,
): CacheSegment | null {
  const record = asRecord(item);
  if (!record) return null;
  const indexValue = finiteNumber(record.index);
  const start = finiteNumber(record.start) ?? finiteNumber(record.startTime) ?? finiteNumber(record.start_time);
  const end = finiteNumber(record.end) ?? finiteNumber(record.endTime) ?? finiteNumber(record.end_time);
  const index = indexValue != null && indexValue >= 0 ? Math.floor(indexValue) : fallbackIndex;
  let startTime = start;
  let endTime = end;
  if (startTime == null || endTime == null) {
    startTime = index * segmentDuration;
    endTime = startTime + segmentDuration;
  }
  if (startTime < 0 || endTime <= startTime) return null;
  const cached = record.cached === undefined ? true : Boolean(record.cached);
  const url = firstString(record, ["url", "cacheUrl", "cache_url", "src"]);
  const originUrl = firstString(record, ["originUrl", "origin_url", "sourceUrl", "source_url"]);
  return {
    index,
    start: startTime,
    end: endTime,
    cached,
    url,
    originUrl,
  };
}

function segmentsFromRanges(
  ranges: unknown[],
  segmentDuration: number,
): CacheSegment[] {
  const out: CacheSegment[] = [];
  for (const item of ranges) {
    const record = asRecord(item);
    if (!record) continue;
    const url = firstString(record, ["url", "cacheUrl", "cache_url", "src"]);
    const cached = record.cached === undefined ? true : Boolean(record.cached);
    const startIndex = finiteNumber(record.startIndex ?? record.start_index);
    const endIndex = finiteNumber(record.endIndex ?? record.end_index);
    if (startIndex != null && endIndex != null && endIndex >= startIndex) {
      const from = Math.max(0, Math.floor(startIndex));
      const to = Math.min(from + 5000, Math.floor(endIndex));
      for (let index = from; index <= to; index += 1) {
        out.push({
          index,
          start: index * segmentDuration,
          end: (index + 1) * segmentDuration,
          cached,
          url,
        });
      }
      continue;
    }
    const start = finiteNumber(record.start) ?? finiteNumber(record.startTime) ?? finiteNumber(record.start_time);
    const end = finiteNumber(record.end) ?? finiteNumber(record.endTime) ?? finiteNumber(record.end_time);
    if (start == null || end == null || start < 0 || end <= start) continue;
    out.push({
      index: Math.floor(start / segmentDuration),
      start,
      end,
      cached,
      url,
    });
  }
  return out;
}

export function normalizeAvailability(
  raw: unknown,
  options: CacheNormalizeOptions = {},
): CacheAvailability {
  const record = asRecord(raw);
  const requestSegmentDuration = positive(options.segmentDuration) ?? DEFAULT_SEGMENT_DURATION;
  if (!record) {
    return {
      hit: false,
      segmentDuration: requestSegmentDuration,
      duration: finiteNumber(options.duration),
      hybridUrl: null,
      segments: [],
    };
  }
  const segmentDuration =
    firstNumber(record, ["segmentDuration", "segment_duration"]) ?? requestSegmentDuration;
  const duration =
    positive(record.duration) ?? finiteNumber(options.duration) ?? null;
  const hybridUrl = firstString(record, [
    "hybridUrl",
    "hybrid_url",
    "playbackUrl",
    "playback_url",
    "cacheStreamUrl",
    "cache_stream_url",
  ]);

  let segments: CacheSegment[] = [];
  const rawSegments = arrayOf(record.segments) ?? arrayOf(record.cachedSegments) ?? arrayOf(record.cached_segments);
  if (rawSegments) {
    segments = rawSegments
      .map((item, index) => normalizeSegment(item, index, segmentDuration))
      .filter((item): item is CacheSegment => item !== null);
  } else {
    const rawRanges =
      arrayOf(record.ranges) ??
      arrayOf(record.cachedRanges) ??
      arrayOf(record.cached_ranges) ??
      arrayOf(record.availableRanges) ??
      arrayOf(record.available_ranges);
    if (rawRanges) segments = segmentsFromRanges(rawRanges, segmentDuration);
  }
  segments.sort((a, b) => a.start - b.start || a.index - b.index);

  const explicitHit = typeof record.hit === "boolean" ? record.hit : typeof record.available === "boolean" ? record.available : null;
  const hit = explicitHit ?? (segments.some((segment) => segment.cached) || Boolean(hybridUrl));

  return {
    hit,
    segmentDuration,
    duration,
    hybridUrl,
    segments,
  };
}

function findAnchorSegmentIndex(segments: CacheSegment[], anchor: number): number {
  let best = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.start <= anchor + 0.25 && segment.end > anchor + 0.05) {
      if (
        best < 0 ||
        (segment.cached && !segments[best].cached) ||
        (segment.cached === segments[best].cached && segment.start > segments[best].start)
      ) {
        best = i;
      }
    }
  }
  return best;
}

function collectCachedRun(
  segments: CacheSegment[],
  anchorIndex: number,
  requireUrl: boolean,
): { run: CacheSegment[]; boundaryTime: number } {
  const run: CacheSegment[] = [];
  let expectedEnd = segments[anchorIndex].start;
  let boundaryTime = segments[anchorIndex].end;
  let i = anchorIndex;
  while (i < segments.length) {
    const segment = segments[i];
    if (!segment.cached) {
      boundaryTime = segment.start;
      break;
    }
    if (requireUrl && !segment.url) {
      boundaryTime = segment.start;
      break;
    }
    if (run.length > 0 && segment.start > expectedEnd + 0.25) {
      boundaryTime = segment.start;
      break;
    }
    if (run.length > 0 && segment.end <= expectedEnd + 0.01) {
      i += 1;
      continue;
    }
    run.push(segment);
    expectedEnd = Math.max(expectedEnd, segment.end);
    boundaryTime = expectedEnd;
    i += 1;
    if (i >= segments.length) {
      boundaryTime = expectedEnd;
      break;
    }
  }
  // If the next segment in the list starts after a gap, hand off at its start.
  if (i < segments.length && segments[i].start > expectedEnd + 0.25) {
    boundaryTime = segments[i].start;
  }
  return { run, boundaryTime };
}

function originPlan(
  base: Omit<PlanBase, "boundaryTime" | "cachedIndexes" | "segments">,
  reason: OriginReason,
  segments: CacheSegment[],
  boundaryTime: number | null = null,
  cachedIndexes: number[] = [],
): PlaybackPlan {
  return {
    mode: "origin",
    ...base,
    boundaryTime,
    cachedIndexes,
    segments,
    hybridUrl: null,
    reason,
  };
}

export function planHybridPlayback(
  availability: CacheAvailability | null | undefined,
  options: CachePlaybackOptions,
): PlaybackPlan {
  const segmentDuration =
    positive(options.segmentDuration) ??
    positive(availability?.segmentDuration) ??
    DEFAULT_SEGMENT_DURATION;
  const resumeTime =
    Number.isFinite(options.resumeTime) && options.resumeTime > 0 ? options.resumeTime : 0;
  const anchor = resumeTime;
  const fillFrom = Math.max(0, Math.floor(anchor / segmentDuration));
  const base = {
    anchor,
    resumeTime,
    fillFrom,
    fillSegmentDuration: segmentDuration,
  };
  const segments = (availability?.segments ?? [])
    .slice()
    .sort((a, b) => a.start - b.start || a.index - b.index);

  if (!availability || !availability.hit) {
    return originPlan(base, availability ? "miss" : "unavailable", segments);
  }

  const anchorIndex = findAnchorSegmentIndex(segments, anchor);
  const anchorSegment = anchorIndex >= 0 ? segments[anchorIndex] : null;
  const hybridUrl = availability.hybridUrl || null;

  if (hybridUrl) {
    if (!anchorSegment || !anchorSegment.cached) {
      return {
        mode: "hybrid-url",
        ...base,
        boundaryTime: null,
        cachedIndexes: [],
        segments,
        hybridUrl,
        reason: "hit",
      };
    }
    const cachedRun = collectCachedRun(segments, anchorIndex, false);
    return {
      mode: "hybrid-url",
      ...base,
      boundaryTime: cachedRun.boundaryTime,
      cachedIndexes: cachedRun.run.map((segment) => segment.index),
      segments,
      hybridUrl,
      reason: "hit",
    };
  }

  if (!anchorSegment) {
    return originPlan(base, "anchor-missing", segments);
  }
  if (!anchorSegment.cached) {
    return originPlan(base, "anchor-uncached", segments);
  }

  if (!options.isHls) {
    // Progressive streams need a backend continuous hybrid URL for a seamless
    // handoff; otherwise fall back to origin immediately (fill still runs).
    return originPlan(base, "unsupported", segments);
  }
  if (options.allowHlsFragments === false) {
    return originPlan(base, "unsupported", segments);
  }

  const cachedRun = collectCachedRun(segments, anchorIndex, true);
  if (cachedRun.run.length === 0) {
    return originPlan(base, "no-cache-url", segments, cachedRun.boundaryTime);
  }
  return {
    mode: "hls-fragments",
    ...base,
    boundaryTime: cachedRun.boundaryTime,
    cachedIndexes: cachedRun.run.map((segment) => segment.index),
    segments,
    hybridUrl: null,
    reason: "hit",
  };
}

/**
 * Return the cached segment for an HLS fragment start time, or null to use the
 * origin URL. Fragments at/after the handoff boundary always return null.
 */
export function resolveHlsFragmentSource(
  plan: PlaybackPlan | null | undefined,
  fragmentStart: number,
): CacheSegment | null {
  if (!plan || plan.mode !== "hls-fragments") return null;
  const allowed = new Set(plan.cachedIndexes);
  for (const segment of plan.segments) {
    if (!segment.cached || !segment.url || !allowed.has(segment.index)) continue;
    if (fragmentStart >= segment.start - 0.25 && fragmentStart < segment.end - 0.05) {
      return segment;
    }
  }
  return null;
}

export function planFillWindow(
  fromTime: number,
  segmentDuration: number = DEFAULT_SEGMENT_DURATION,
  count: number = CACHE_FILL_COUNT,
): FillWindow {
  const duration = positive(segmentDuration) ?? DEFAULT_SEGMENT_DURATION;
  const safeFrom = Number.isFinite(fromTime) && fromTime > 0 ? fromTime : 0;
  const fromSegment = Math.max(0, Math.floor(safeFrom / duration));
  const total = Math.max(1, Math.min(24, Math.floor(Number.isFinite(count) ? count : CACHE_FILL_COUNT)));
  const segments: FillSegment[] = Array.from({ length: total }, (_, offset) => {
    const index = fromSegment + offset;
    return { index, start: index * duration, end: (index + 1) * duration };
  });
  return {
    fromSegment,
    fromTime: safeFrom,
    endTime: (fromSegment + total) * duration,
    segmentDuration: duration,
    segments,
  };
}
