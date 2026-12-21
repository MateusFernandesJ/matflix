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

export type Stream = {
  token: string;
  title: string;
  description: string;
  quality: string;
  mime_type: string;
  size_bytes: number;
  file_name: string;
  playback_url: string;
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
export async function api<T>(_settings: Settings, path: string): Promise<T> {
  const response = await fetch(`/api/fenix${path}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("Sessão expirada. Entre novamente.");
  }
  if (response.status === 503) throw new Error("Serviço de vídeo indisponível no momento.");
  if (!response.ok) throw new Error(`API respondeu ${response.status}`);
  return response.json() as Promise<T>;
}

export const titleFor = (item: Pick<TmdbItem, "title" | "name">) => item.title || item.name || "Sem título";
export const yearFor = (item: Pick<TmdbItem, "release_date" | "first_air_date">) =>
  (item.release_date || item.first_air_date || "").slice(0, 4);

/** Same-origin stream URL served by the worker proxy (cookie-authenticated). */
export const streamUrl = (_settings: Settings, stream: Stream) => {
  const path = stream.playback_url.startsWith("/") ? stream.playback_url : `/${stream.playback_url}`;
  return `/api/fenix${path}`;
};

export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
