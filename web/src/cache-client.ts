import { mediaUrl, notifyUnauthorized, type Settings, type Stream } from "./api";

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
};

export type CacheLookupOptions = {
  segment?: number;
  range?: string;
  signal?: AbortSignal;
};

export type CacheFillOptions = {
  segment?: number;
  count?: number;
  signal?: AbortSignal;
};

export const CACHE_FILL_COUNT = 6;
const DEFAULT_LOOKUP_TIMEOUT_MS = 1500;

function parseLookupTimeout(): number {
  const raw = Number(import.meta.env.VITE_CACHE_LOOKUP_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 150 && raw <= 5000) return Math.floor(raw);
  return DEFAULT_LOOKUP_TIMEOUT_MS;
}

export const CACHE_LOOKUP_TIMEOUT_MS = parseLookupTimeout();

function cacheBasePath(): string {
  const raw = (import.meta.env.VITE_CACHE_BASE_PATH || "/api/cache").trim().replace(/\/+$/, "");
  return raw.startsWith("/") ? raw : `/${raw}`;
}

export function isCacheEnabled(): boolean {
  return import.meta.env.VITE_CACHE_ENABLED !== "false";
}

export function cacheTokenFor(stream: Stream | null | undefined): string | null {
  if (!stream) return null;
  const token = (stream.cache_token || "").trim();
  return /^[a-fA-F0-9]{16,128}$/.test(token) ? token : null;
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

/** Fire-and-forget request so the backend caches upcoming segments in R2. */
export async function requestCacheFill(
  settings: Settings,
  stream: Stream,
  options: CacheFillOptions = {},
): Promise<boolean> {
  const token = cacheTokenFor(stream);
  if (!isCacheEnabled() || !token) return false;
  const count = Math.max(1, Math.min(8, Math.floor(options.count ?? CACHE_FILL_COUNT)));
  const body: Record<string, number> = { count };
  if (options.segment != null) body.segment = Math.max(0, Math.floor(options.segment));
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
