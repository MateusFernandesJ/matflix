import { mediaUrl, notifyUnauthorized, streamUrl, type Settings, type Stream } from "./api.ts";

export type CacheContext = {
  mediaType?: "movie" | "series" | "anime";
  id?: number;
  season?: number;
  episode?: number;
};

export type CacheAvailability = {
  enabled: boolean;
  token: string;
  media_kind: string;
  total_size: number;
  segment_bytes: number;
  total_segments: number;
  cached_segments: number;
  cached_bytes: number;
  fully_cached: boolean;
  segments: number[];
  requested_range_cached?: boolean | null;
  clip_id?: string;
  clip_start_seconds?: number;
  clip_end_seconds?: number;
  total_clip_bytes?: number;
};

export type CacheLookupOptions = {
  segment?: number;
  range?: string;
  signal?: AbortSignal;
};

export type CacheFillOptions = {
  positionSeconds?: number;
  durationSeconds?: number;
  clipDurationSeconds?: number;
  segment?: number;
  count?: number;
  signal?: AbortSignal;
};

export type ResumeStorageKeyParams = {
  user?: string | null;
  mediaType?: string | null;
  id?: number | string | null;
  season?: number | null;
  episode?: number | null;
  streamId?: string | null;
};

export type ExitClipPlan = {
  clipStartSeconds: number;
  clipEndSeconds: number;
  estimatedBitrateBps: number;
  byteStart: number;
  byteEnd: number;
  estimatedClipBytes: number;
};

export const DEFAULT_CLIP_DURATION_SECONDS = 12;
export const CACHE_FILL_COUNT = 6;
const DEFAULT_LOOKUP_TIMEOUT_MS = 1500;
const MIN_CLIP_BYTES = 65_536;
const MAX_CLIP_BYTES = 67_108_864;

function readEnv(key: string): string | undefined {
  const meta = import.meta as ImportMeta & { env?: Record<string, string | undefined> };
  return meta?.env?.[key];
}

function parseLookupTimeout(): number {
  const raw = Number(readEnv("VITE_CACHE_LOOKUP_TIMEOUT_MS"));
  if (Number.isFinite(raw) && raw >= 150 && raw <= 5000) return Math.floor(raw);
  return DEFAULT_LOOKUP_TIMEOUT_MS;
}

export const CACHE_LOOKUP_TIMEOUT_MS = parseLookupTimeout();

function cacheBasePath(): string {
  const raw = (readEnv("VITE_CACHE_BASE_PATH") || "/api/cache").trim().replace(/\/+$/, "");
  return raw.startsWith("/") ? raw : `/${raw}`;
}

export function isCacheEnabled(): boolean {
  return readEnv("VITE_CACHE_ENABLED") !== "false";
}

function normalizeUserPart(user?: string | null): string {
  const clean = (user || "").trim().toLowerCase();
  return clean || "anon";
}

export function continueStorageKey(user?: string | null): string {
  return `samflix:continue:u:${encodeURIComponent(normalizeUserPart(user))}`;
}

export function myListStorageKey(user?: string | null): string {
  return `samflix:mylist:u:${encodeURIComponent(normalizeUserPart(user))}`;
}

export type PreferredSource = {
  streamId: string;
  provider: string;
  quality: string;
  kind: string;
  audio: "dub" | "sub" | "";
  updatedAt: number;
};

export function preferredSourceStorageKey(user?: string | null): string {
  return `samflix:source:u:${encodeURIComponent(normalizeUserPart(user))}`;
}

export function inferStreamAudio(
  stream: Pick<Stream, "kind" | "title" | "file_name"> | null | undefined,
): "dub" | "sub" | "" {
  if (!stream) return "";
  const kind = (stream.kind || "").trim().toLowerCase();
  if (kind === "dub") return "dub";
  if (kind === "sub") return "sub";
  const text = `${stream.title || ""} ${stream.file_name || ""}`;
  if (/\bdub/i.test(text) || /dublado/i.test(text)) return "dub";
  if (/\bsub\b|\bleg/i.test(text) || /legendado/i.test(text)) return "sub";
  return "";
}

export function toPreferredSource(
  stream: Pick<Stream, "file_name" | "quality" | "title" | "provider" | "kind">,
): PreferredSource {
  return {
    streamId: streamKeyFor(stream),
    provider: (stream.provider || "").trim().toLowerCase(),
    quality: (stream.quality || "").trim().toLowerCase(),
    kind: (stream.kind || "").trim().toLowerCase(),
    audio: inferStreamAudio(stream),
    updatedAt: Date.now(),
  };
}

export function loadPreferredSource(user?: string | null): PreferredSource | null {
  try {
    const raw = localStorage.getItem(preferredSourceStorageKey(user));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PreferredSource>;
    if (!parsed || typeof parsed !== "object") return null;
    const streamId = typeof parsed.streamId === "string" ? parsed.streamId.trim() : "";
    const provider = typeof parsed.provider === "string" ? parsed.provider.trim().toLowerCase() : "";
    const quality = typeof parsed.quality === "string" ? parsed.quality.trim().toLowerCase() : "";
    const kind = typeof parsed.kind === "string" ? parsed.kind.trim().toLowerCase() : "";
    const audio = parsed.audio === "dub" || parsed.audio === "sub" ? parsed.audio : "";
    if (!streamId && !provider && !quality && !audio) return null;
    return {
      streamId,
      provider,
      quality,
      kind,
      audio,
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function savePreferredSource(
  user: string | null | undefined,
  stream: Pick<Stream, "file_name" | "quality" | "title" | "provider" | "kind">,
): PreferredSource {
  const pref = toPreferredSource(stream);
  try {
    localStorage.setItem(preferredSourceStorageKey(user), JSON.stringify(pref));
  } catch {
    // Ignore storage quota errors
  }
  return pref;
}

/**
 * Selects the best matching stream for the user's saved source preference:
 * exact stream key (same movie/episode) -> matching provider+quality+audio
 * (across episodes/titles) -> partial attribute matches -> fallback streamId ->
 * dubbed default -> first available stream.
 */
export function selectPreferredStream(
  streams: Stream[],
  preferred?: PreferredSource | null,
  fallbackStreamId?: string,
): Stream {
  if (!streams.length) return streams[0];
  if (preferred) {
    let best: Stream | null = null;
    let bestScore = 0;
    let bestIsDub = false;

    for (const candidate of streams) {
      const idMatch = Boolean(preferred.streamId && streamKeyFor(candidate) === preferred.streamId);
      const candProvider = (candidate.provider || "").trim().toLowerCase();
      const candQuality = (candidate.quality || "").trim().toLowerCase();
      const candAudio = inferStreamAudio(candidate);
      const providerMatch = Boolean(preferred.provider && candProvider === preferred.provider);
      const qualityMatch = Boolean(preferred.quality && candQuality === preferred.quality);
      const audioMatch = Boolean(preferred.audio && candAudio === preferred.audio);

      let score = 0;
      if (idMatch) score = 100;
      else if (providerMatch && qualityMatch && audioMatch) score = 80;
      else if (providerMatch && qualityMatch) score = 70;
      else if (qualityMatch && audioMatch) score = 60;
      else if (providerMatch && audioMatch) score = 55;
      else if (qualityMatch) score = 40;
      else if (providerMatch) score = 30;
      else if (audioMatch) score = 20;

      const isDub = candAudio === "dub";
      if (score > bestScore || (score > 0 && score === bestScore && isDub && !bestIsDub)) {
        best = candidate;
        bestScore = score;
        bestIsDub = isDub;
      }
    }

    if (best) return best;
  }
  if (fallbackStreamId) {
    const matched = streams.find((s) => streamKeyFor(s) === fallbackStreamId);
    if (matched) return matched;
  }
  const dubbed = streams.find((s) => /dub/i.test(s.title) || /dub/i.test(s.file_name));
  return dubbed || streams[0];
}

export function streamKeyFor(
  stream: Pick<Stream, "file_name" | "quality" | "title" | "provider"> | null | undefined,
): string {
  if (!stream) return "default";
  const provider = (stream.provider || "").trim().toLowerCase();
  const quality = (stream.quality || "").trim().toLowerCase();
  const file = (stream.file_name || stream.title || "").trim();
  const combined = [provider, quality, file].filter(Boolean).join("|");
  return combined || "default";
}

export function buildResumeStorageKey(params: ResumeStorageKeyParams): string {
  const user = encodeURIComponent(normalizeUserPart(params.user));
  const media = encodeURIComponent(((params.mediaType || "movie").trim().toLowerCase()) || "movie");
  const id = encodeURIComponent(String(params.id ?? 0));
  const season =
    params.season != null && Number.isFinite(Number(params.season))
      ? Math.max(0, Math.floor(Number(params.season)))
      : 0;
  const episode =
    params.episode != null && Number.isFinite(Number(params.episode))
      ? Math.max(0, Math.floor(Number(params.episode)))
      : 0;
  const streamId = encodeURIComponent((params.streamId || "default").trim() || "default");
  return `samflix:resume:u:${user}:m:${media}:id:${id}:s:${season}:e:${episode}:st:${streamId}`;
}

export function isHlsStream(stream: Pick<Stream, "is_hls" | "playback_url" | "mime_type">): boolean {
  return (
    Boolean(stream.is_hls) ||
    stream.playback_url.includes("/stream/hls/") ||
    stream.mime_type.toLowerCase().includes("mpegurl")
  );
}

export function cacheTokenFor(stream: Stream | null | undefined): string | null {
  if (!stream) return null;
  const token = (stream.cache_token || "").trim();
  return /^[a-fA-F0-9]{16,128}$/.test(token) ? token : null;
}

export function selectPlaybackSource(
  settings: Settings,
  stream: Stream,
  availability: CacheAvailability | null | undefined,
  cacheFailed = false,
): { url: string; mode: "cache" | "origin" } {
  if (
    !isHlsStream(stream) &&
    !cacheFailed &&
    Boolean(stream.cache_playback_url) &&
    Boolean(availability?.enabled) &&
    (availability?.cached_segments ?? 0) > 0
  ) {
    return { url: streamUrl(settings, stream, true), mode: "cache" };
  }
  return { url: streamUrl(settings, stream, false), mode: "origin" };
}

export function computeExitClipPlan(
  positionSeconds: number,
  durationSeconds: number,
  totalSizeBytes: number,
  clipDurationSeconds = DEFAULT_CLIP_DURATION_SECONDS,
): ExitClipPlan | null {
  if (
    !Number.isFinite(positionSeconds) ||
    !Number.isFinite(durationSeconds) ||
    !Number.isFinite(totalSizeBytes) ||
    durationSeconds <= 0 ||
    totalSizeBytes <= 0
  ) {
    return null;
  }
  const pos = Math.max(0, Math.min(durationSeconds, positionSeconds));
  const remaining = Math.max(0, durationSeconds - pos);
  if (remaining < 0.5) return null;

  const targetSecs = Math.max(10, Math.min(15, clipDurationSeconds));
  const effectiveSecs = Math.min(targetSecs, remaining);
  const clipEndSeconds = Math.min(durationSeconds, pos + effectiveSecs);
  const estimatedBitrateBps = totalSizeBytes / durationSeconds;
  const byteStart = Math.min(
    totalSizeBytes - 1,
    Math.max(0, Math.floor((pos / durationSeconds) * totalSizeBytes)),
  );
  const availBytes = totalSizeBytes - byteStart;
  const rawClipBytes = Math.max(1, Math.ceil(estimatedBitrateBps * effectiveSecs));
  const minBytes = Math.min(MIN_CLIP_BYTES, availBytes);
  const estimatedClipBytes = Math.min(
    availBytes,
    Math.max(minBytes, Math.min(MAX_CLIP_BYTES, rawClipBytes)),
  );
  if (estimatedClipBytes <= 0) return null;
  const byteEnd = byteStart + estimatedClipBytes - 1;
  return {
    clipStartSeconds: pos,
    clipEndSeconds,
    estimatedBitrateBps,
    byteStart,
    byteEnd,
    estimatedClipBytes,
  };
}

export function resolveCacheMediaUrl(settings: Settings, path: string): string {
  return mediaUrl(settings, path);
}

/** Discreet debug log: fixed event/outcome codes only, never URLs, tokens or ids. */
export function debugCache(event: string, outcome: string): void {
  if (readEnv("DEV") || readEnv("VITE_CACHE_DEBUG") === "true") {
    console.debug(`[cache] ${event}: ${outcome}`);
  }
}

function normalizeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeAvailability(raw: unknown): CacheAvailability | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const token = typeof data.token === "string" ? data.token : "";
  if (!token) return null;
  const segments = Array.isArray(data.segments)
    ? data.segments.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
    : [];
  return {
    enabled: Boolean(data.enabled),
    token,
    media_kind: typeof data.media_kind === "string" ? data.media_kind : "",
    total_size: normalizeNumber(data.total_size),
    segment_bytes: normalizeNumber(data.segment_bytes),
    total_segments: normalizeNumber(data.total_segments),
    cached_segments: normalizeNumber(data.cached_segments),
    cached_bytes: normalizeNumber(data.cached_bytes),
    fully_cached: Boolean(data.fully_cached),
    segments,
    requested_range_cached:
      typeof data.requested_range_cached === "boolean" ? data.requested_range_cached : null,
    clip_id: typeof data.clip_id === "string" ? data.clip_id : undefined,
    clip_start_seconds:
      typeof data.clip_start_seconds === "number" ? data.clip_start_seconds : undefined,
    clip_end_seconds:
      typeof data.clip_end_seconds === "number" ? data.clip_end_seconds : undefined,
    total_clip_bytes:
      typeof data.total_clip_bytes === "number" ? data.total_clip_bytes : undefined,
  };
}

async function fetchJson(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; data: unknown } | null> {
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
    });
    if (response.status === 401) notifyUnauthorized();
    if (!response.ok) return { ok: false, status: response.status, data: null };
    const data: unknown = await response.json();
    return { ok: true, status: response.status, data };
  } catch {
    return null;
  }
}

/** Reads the R2 availability of a stream token. Never throws and never blocks playback. */
export async function fetchCacheAvailability(
  settings: Settings,
  stream: Stream,
  options: CacheLookupOptions = {},
): Promise<CacheAvailability | null> {
  const token = cacheTokenFor(stream);
  if (!isCacheEnabled() || !token) return null;
  const params = new URLSearchParams();
  if (options.segment != null) params.set("segment", String(options.segment));
  const query = params.toString();
  const url = mediaUrl(
    settings,
    `${cacheBasePath()}/availability/${encodeURIComponent(token)}${query ? `?${query}` : ""}`,
  );
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.range) headers.Range = options.range;
  const result = await fetchJson(url, { method: "GET", headers, signal: options.signal });
  if (!result?.ok) return null;
  return normalizeAvailability(result.data);
}

/** Fire-and-forget request so the backend caches a 10–15s clip in R2 on player exit. */
export async function requestCacheFill(
  settings: Settings,
  stream: Stream,
  options: CacheFillOptions = {},
): Promise<boolean> {
  const token = cacheTokenFor(stream);
  if (!isCacheEnabled() || !token) return false;
  const body: Record<string, number> = {};
  if (
    options.positionSeconds != null &&
    options.durationSeconds != null &&
    Number.isFinite(options.positionSeconds) &&
    Number.isFinite(options.durationSeconds) &&
    options.durationSeconds > 0
  ) {
    body.position_seconds = Math.max(0, options.positionSeconds);
    body.duration_seconds = options.durationSeconds;
    body.clip_duration_seconds = Math.max(
      10,
      Math.min(15, options.clipDurationSeconds ?? DEFAULT_CLIP_DURATION_SECONDS),
    );
  } else {
    body.count = Math.max(1, Math.min(8, Math.floor(options.count ?? CACHE_FILL_COUNT)));
    if (options.segment != null) body.segment = Math.max(0, Math.floor(options.segment));
  }
  const url = mediaUrl(settings, `${cacheBasePath()}/fill/${encodeURIComponent(token)}`);
  const result = await fetchJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: options.signal,
    keepalive: true,
  });
  if (!result) return false;
  return result.ok || result.status === 202;
}
