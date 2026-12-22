export type Settings = { apiBase: string; apiKey: string; tmdbToken: string };

export type TmdbItem = {
  id: number;
  title?: string;
  name?: string;
  overview: string;
  release_date?: string;
  first_air_date?: string;
  media_type: "movie" | "tv";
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
};

export type Season = { id: number; season_number: number; title: string; episode_count: number };
export type Episode = { id: number; episode_number: number; title: string };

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

export async function findTitles(query: string, token: string): Promise<TmdbItem[]> {
  if (!token) throw new Error("Informe seu token de leitura TMDB nas configurações.");
  const { isJwt, headers } = tmdbAuth(token);
  const url = isJwt
    ? `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(query)}&language=pt-BR&include_adult=false`
    : `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(query)}&language=pt-BR&include_adult=false&api_key=${encodeURIComponent(token)}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`TMDB respondeu ${response.status}`);
  const data = (await response.json()) as { results: TmdbItem[] };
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

export const titleFor = (item: TmdbItem) => item.title || item.name || "Sem título";
export const yearFor = (item: TmdbItem) => (item.release_date || item.first_air_date || "").slice(0, 4);
export const streamUrl = (settings: Settings, stream: Stream) => `${cleanBase(settings.apiBase)}${stream.playback_url}`;
export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
