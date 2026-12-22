import {
  normalizeAnimePayload,
  normalizeSkipTimes,
  type AnimePayload,
  type NormalizedSkipTimes,
  type SkipTimesInput,
  type StreamLike,
  type SubtitleLike,
} from "./anime-logic";

export type Settings = { apiBase: string; apiKey: string; tmdbToken: string };

export type TmdbItem = {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview: string;
  release_date?: string;
  first_air_date?: string;
  media_type: "movie" | "tv";
  genre_ids?: number[];
  original_language?: string;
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

export type SkipTimes = NormalizedSkipTimes;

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
  is_hls?: boolean;
  subtitles?: { url: string; lang: string; label: string; default?: boolean }[];
  skipTimes?: SkipTimes;
  cache_token?: string;
  cache_playback_url?: string;
};

export type Season = { id: number; season_number: number; title: string; episode_count: number };
export type Episode = { id: number; episode_number: number; title: string };

export type AnimeStreamsPayload = AnimePayload<Stream> & {
  error?: string;
  message?: string;
};

export type NormalizedAnimeResult = {
  streams: Stream[];
  providerUsed: string;
  malId: number | null;
  skipTimes: SkipTimes | null;
};

export type TmdbTvDetails = {
  seasons?: { season_number: number; name?: string; episode_count?: number }[];
  number_of_episodes?: number;
};

export type TmdbEpisode = { episode_number: number; name?: string; overview?: string };

const cleanBase = (base: string) => base.trim().replace(/\/$/, "");

function authHeaders(settings: Settings): Record<string, string> {
  return {
    Authorization: `Bearer ${settings.apiKey}`,
    "ngrok-skip-browser-warning": "true",
  };
}

export async function api<T>(settings: Settings, path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${cleanBase(settings.apiBase)}${path}`, {
    headers: authHeaders(settings),
    signal,
  });
  if (!response.ok) throw new Error(`API respondeu ${response.status}`);
  return response.json() as Promise<T>;
}

export async function fetchSubtitleVtt(
  settings: Settings,
  vttUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(`${cleanBase(settings.apiBase)}${vttUrl}`, {
    headers: { ...authHeaders(settings), Accept: "text/vtt, text/plain" },
    signal,
  });
  if (!response.ok) throw new Error(`Legenda respondeu ${response.status}`);
  return response.text();
}

function tmdbAuth(token: string): { isJwt: boolean; headers: Record<string, string> } {
  const isJwt = token.includes(".");
  const headers: Record<string, string> = { accept: "application/json" };
  if (isJwt) headers.Authorization = `Bearer ${token}`;
  return { isJwt, headers };
}

async function tmdbFetch<T>(path: string, token: string): Promise<T> {
  if (!token) throw new Error("Informe seu token de leitura TMDB nas configurações.");
  const isJwt = token.includes(".");
  const separator = path.includes("?") ? "&" : "?";
  const url = `https://api.themoviedb.org/3${path}${separator}language=pt-BR${
    isJwt ? "" : `&api_key=${encodeURIComponent(token)}`
  }`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (isJwt) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`TMDB respondeu ${response.status}`);
  return response.json() as Promise<T>;
}

export async function findTitles(query: string, token: string): Promise<TmdbItem[]> {
  const data = await tmdbFetch<{ results: TmdbItem[] }>(
    `/search/multi?query=${encodeURIComponent(query)}&include_adult=false`,
    token,
  );
  return data.results.filter((item) => item.media_type === "movie" || item.media_type === "tv");
}

export async function findImdbId(
  mediaType: "movie" | "tv",
  tmdbId: number,
  token: string,
): Promise<string | undefined> {
  if (!token || tmdbId <= 0) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const { isJwt, headers } = tmdbAuth(token);
    const url = isJwt
      ? `https://api.themoviedb.org/3/${mediaType}/${tmdbId}/external_ids`
      : `https://api.themoviedb.org/3/${mediaType}/${tmdbId}/external_ids?api_key=${encodeURIComponent(token)}`;
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) return undefined;
    const data = (await response.json()) as { imdb_id?: string | null };
    return typeof data.imdb_id === "string" && /^tt\d+$/.test(data.imdb_id.trim())
      ? data.imdb_id.trim()
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function tmdbTvDetails(id: number, token: string): Promise<TmdbTvDetails> {
  return tmdbFetch<TmdbTvDetails>(`/tv/${id}`, token);
}

export async function tmdbSeasonEpisodes(id: number, seasonNumber: number, token: string): Promise<TmdbEpisode[]> {
  const data = await tmdbFetch<{ episodes?: TmdbEpisode[] }>(`/tv/${id}/season/${seasonNumber}`, token);
  return data.episodes ?? [];
}

export const titleFor = (item: TmdbItem) => item.title || item.name || "Sem título";
export const originalTitleFor = (item: TmdbItem) =>
  (item.original_title || item.original_name || titleFor(item)).trim();
export const yearFor = (item: TmdbItem) => (item.release_date || item.first_air_date || "").slice(0, 4);

/** Prefix a local backend path with the configured API base. Absolute URLs pass through. */
export const mediaUrl = (settings: Settings, path: string) => {
  if (!path) return "";
  if (/^https?:\/\//i.test(path)) return path;
  return `${cleanBase(settings.apiBase)}${path.startsWith("/") ? path : `/${path}`}`;
};
export const streamUrl = (settings: Settings, stream: Stream) => mediaUrl(settings, stream.playback_url);
export const subtitleUrl = (settings: Settings, url: string) => mediaUrl(settings, url);

export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;

/** Normalize an anime streams response into the existing Stream list shape. */
export function normalizeAnimeStreams(payload: AnimeStreamsPayload): NormalizedAnimeResult {
  const normalized = normalizeAnimePayload<Stream>(payload);
  return {
    streams: normalized.streams,
    providerUsed: normalized.providerUsed,
    malId: normalized.malId,
    skipTimes: normalized.skipTimes,
  };
}

export async function fetchSkipTimes(
  settings: Settings,
  malId: number,
  episode: number,
): Promise<SkipTimes | null> {
  if (!malId || malId <= 0 || !episode || episode <= 0) return null;
  try {
    const data = await api<SkipTimesInput & { found?: boolean }>(
      settings,
      `/api/anime/skip-times/${malId}/${episode}`,
    );
    return normalizeSkipTimes(data);
  } catch {
    return null;
  }
}
