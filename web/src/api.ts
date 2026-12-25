export type Settings = {
  apiBase: string;
  apiKey: string;
  tmdbToken: string;
  fanartKey: string;
  omdbKey: string;
  tvmazeKey: string;
};

export type MediaType = "movie" | "tv";

export type TmdbItem = {
  id: number;
  title?: string;
  name?: string;
  overview: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  genre_ids?: number[];
  media_type: MediaType;
};

export type SubtitleTrack = {
  id: string;
  language: string;
  label: string;
  display: string;
  format: string;
  source: string;
  release: string;
  hearing_impaired: boolean;
  ai_translated: boolean;
  machine_translated: boolean;
  default: boolean;
  vtt_url: string;
};

export type SubtitlesResponse = {
  status: "ok" | "empty" | "disabled" | "unavailable";
  subtitles: SubtitleTrack[];
};

export type AudioKind = "dub" | "sub";

export type Stream = {
  token: string;
  title: string;
  description: string;
  quality: string;
  mime_type: string;
  size_bytes: number;
  file_name: string;
  playback_url: string;
  subtitles_url?: string;
  provider?: string;
  kind?: "dub" | "sub" | string;
  is_hls?: boolean;
  kind?: AudioKind;
  audioKind?: AudioKind;
  audio_kind?: AudioKind;
  subtitles?: { url: string; lang: string; label: string; default?: boolean }[];
  skipTimes?: {
    introStart?: number | null;
    introEnd?: number | null;
    outroStart?: number | null;
    outroEnd?: number | null;
  } | null;
  cache_token?: string;
  cache_playback_url?: string;
};

export type Season = { id: number; season_number: number; title: string; episode_count: number };
export type Episode = { id: number; episode_number: number; title: string };

/** Notify the app when the session cookie is missing or expired. */
export function notifyUnauthorized() {
  try {
    window.dispatchEvent(new Event("samflix:unauthorized"));
  } catch {
    // Ignore non-browser environments
  }
}

/**
 * Calls the Fenix API through the SAMFLIX worker proxy.
 * The worker injects the server-side Bearer key; the browser sends only the HttpOnly session cookie.
 */
export class ApiHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(_settings: Settings, path: string): Promise<T> {
  const response = await fetch(`/api/fenix${path}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new ApiHttpError("Sessão expirada. Entre novamente.", 401);
  }
  if (response.status === 503) throw new ApiHttpError("Serviço de vídeo indisponível no momento.", 503);
  if (!response.ok) throw new ApiHttpError(`API respondeu ${response.status}`, response.status);
  return response.json() as Promise<T>;
}

export async function fetchSubtitleVtt(
  _settings: Settings,
  vttUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const path = vttUrl.startsWith("/") ? vttUrl : `/${vttUrl}`;
  const response = await fetch(`/api/fenix${path}`, {
    credentials: "same-origin",
    headers: { accept: "text/vtt, text/plain" },
    signal,
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("Sessão expirada. Entre novamente.");
  }
  if (!response.ok) throw new Error(`Legenda respondeu ${response.status}`);
  return response.text();
}

export const titleFor = (item: Pick<TmdbItem, "title" | "name">) => item.title || item.name || "Sem título";
export const yearFor = (item: Pick<TmdbItem, "release_date" | "first_air_date">) =>
  (item.release_date || item.first_air_date || "").slice(0, 4);

export const mediaUrl = (_settings: Settings, path: string) => {
  if (!path) return "";
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `/api/fenix${normalized}`;
};

/** Same-origin stream URL served by the worker proxy (cookie-authenticated). */
export const streamUrl = (settings: Settings, stream: Stream, preferCache = false) =>
  mediaUrl(settings, preferCache && stream.cache_playback_url ? stream.cache_playback_url : stream.playback_url);

export const subtitleUrl = (settings: Settings, url: string) => mediaUrl(settings, url);

export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
