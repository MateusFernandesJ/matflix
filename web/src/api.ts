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

const cleanBase = (base: string) => base.trim().replace(/\/$/, "");

export async function api<T>(settings: Settings, path: string): Promise<T> {
  if (!settings.apiBase || !settings.apiKey) {
    throw new Error("Configure a API Rust e a Chave Fenix em Configurações.");
  }
  const response = await fetch(`${cleanBase(settings.apiBase)}${path}`, {
    headers: { Authorization: `Bearer ${settings.apiKey}`, "ngrok-skip-browser-warning": "true" },
  });
  if (!response.ok) throw new Error(`API respondeu ${response.status}`);
  return response.json() as Promise<T>;
}

export const titleFor = (item: Pick<TmdbItem, "title" | "name">) => item.title || item.name || "Sem título";
export const yearFor = (item: Pick<TmdbItem, "release_date" | "first_air_date">) =>
  (item.release_date || item.first_air_date || "").slice(0, 4);
export const streamUrl = (settings: Settings, stream: Stream) => `${cleanBase(settings.apiBase)}${stream.playback_url}`;
export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
