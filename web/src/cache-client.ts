import { mediaUrl, type Settings, type Stream } from "./api";
import {
  DEFAULT_SEGMENT_DURATION,
  normalizeAvailability,
  planFillWindow,
  type CacheAvailability,
  type FillWindow,
} from "./cache-logic";

export type CacheContext = {
  mediaType?: "movie" | "series" | "anime";
  id?: number;
  season?: number;
  episode?: number;
};

export type CacheLookupOptions = {
  resumeTime: number;
  duration?: number;
  isHls: boolean;
  signal?: AbortSignal;
};

export type CacheFillOptions = {
  fromTime: number;
  duration?: number;
  isHls: boolean;
  signal?: AbortSignal;
  count?: number;
};

const DEFAULT_LOOKUP_TIMEOUT_MS = 650;

function parseLookupTimeout(): number {
  const raw = Number(import.meta.env.VITE_CACHE_LOOKUP_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 150 && raw <= 5000) return Math.floor(raw);
  return DEFAULT_LOOKUP_TIMEOUT_MS;
}

export const CACHE_LOOKUP_TIMEOUT_MS = parseLookupTimeout();

function cleanBase(base: string): string {
  return base.trim().replace(/\/+$/, "");
}

function cacheBasePath(): string {
  const raw = (import.meta.env.VITE_CACHE_BASE_PATH || "/api/cache").trim().replace(/\/+$/, "");
  return raw.startsWith("/") ? raw : `/${raw}`;
}

export function isCacheEnabled(): boolean {
  return import.meta.env.VITE_CACHE_ENABLED !== "false";
}

/** Prefix used by cache endpoint requests; the loader adds auth only for this prefix. */
export function cacheRequestPrefix(settings: Settings): string {
  return `${cleanBase(settings.apiBase)}${cacheBasePath()}/`;
}

function cacheEndpoint(settings: Settings, path: string): string {
  return `${cacheRequestPrefix(settings)}${path.replace(/^\/+/, "")}`;
}

/**
 * Reuse the existing API identity: the backend authenticates the Bearer token
 * (or its existing session) and maps it to the user's cache namespace.
 * No R2 key, secret or account id is ever known or sent by the frontend.
 */
function cacheHeaders(settings: Settings, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { "ngrok-skip-browser-warning": "true" };
  if (json) headers["Content-Type"] = "application/json";
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  return headers;
}

function mediaPayload(stream: Stream, isHls: boolean) {
  return {
    token: stream.token || undefined,
    fileName: stream.file_name,
    provider: stream.provider || undefined,
    playbackUrl: stream.playback_url,
    isHls,
  };
}

function contextPayload(context?: CacheContext) {
  if (!context) return undefined;
  return {
    mediaType: context.mediaType,
    id: context.id,
    season: context.season,
    episode: context.episode,
  };
}

export function resolveCacheMediaUrl(settings: Settings, path: string): string {
  return mediaUrl(settings, path);
}

/** Discreet debug log: fixed event/outcome codes only, never URLs, tokens or ids. */
export function debugCache(event: string, outcome: string): void {
  if (import.meta.env.DEV || import.meta.env.VITE_CACHE_DEBUG === "true") {
    console.debug(`[cache] ${event}: ${outcome}`);
  }
}

export async function fetchCacheAvailability(
  settings: Settings,
  stream: Stream,
  context: CacheContext | undefined,
  options: CacheLookupOptions,
): Promise<CacheAvailability | null> {
  if (!isCacheEnabled() || !settings.apiBase) return null;
  const resumeTime = Number.isFinite(options.resumeTime) && options.resumeTime > 0 ? options.resumeTime : 0;
  const body = {
    media: mediaPayload(stream, options.isHls),
    context: contextPayload(context),
    resumeTime,
    duration: Number.isFinite(options.duration) && (options.duration ?? 0) > 0 ? options.duration : undefined,
    segmentDuration: DEFAULT_SEGMENT_DURATION,
  };
  try {
    const response = await fetch(cacheEndpoint(settings, "availability"), {
      method: "POST",
      headers: cacheHeaders(settings, true),
      body: JSON.stringify(body),
      signal: options.signal,
      cache: "no-store",
    });
    if (!response.ok) return null;
    const raw: unknown = await response.json();
    return normalizeAvailability(raw, {
      segmentDuration: DEFAULT_SEGMENT_DURATION,
      duration: options.duration,
    });
  } catch {
    return null;
  }
}

export function buildFillWindow(fromTime: number, count?: number): FillWindow {
  return planFillWindow(fromTime, DEFAULT_SEGMENT_DURATION, count);
}

/**
 * Fire-and-forget request so the backend caches the next segments in R2.
 * Never blocks playback; errors are swallowed and aborted on stream changes.
 */
export async function requestCacheFill(
  settings: Settings,
  stream: Stream,
  context: CacheContext | undefined,
  options: CacheFillOptions,
): Promise<boolean> {
  if (!isCacheEnabled() || !settings.apiBase) return false;
  const window = buildFillWindow(options.fromTime, options.count);
  const body = {
    media: mediaPayload(stream, options.isHls),
    context: contextPayload(context),
    fromTime: window.fromTime,
    fromSegment: window.fromSegment,
    segmentDuration: window.segmentDuration,
    segments: window.segments,
    isHls: options.isHls,
    duration: Number.isFinite(options.duration) && (options.duration ?? 0) > 0 ? options.duration : undefined,
  };
  try {
    const response = await fetch(cacheEndpoint(settings, "fill"), {
      method: "POST",
      headers: cacheHeaders(settings, true),
      body: JSON.stringify(body),
      signal: options.signal,
      cache: "no-store",
      keepalive: true,
    });
    return response.ok || response.status === 202;
  } catch {
    return false;
  }
}
