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
  const response = await fetch(`${cleanBase(settings.apiBase)}${path}`, {
    headers: { Authorization: `Bearer ${settings.apiKey}`, "ngrok-skip-browser-warning": "true" },
  });
  if (!response.ok) throw new Error(`API respondeu ${response.status}`);
  return response.json() as Promise<T>;
}

export async function findTitles(query: string, token: string): Promise<TmdbItem[]> {
  if (!token) throw new Error("Informe seu token de leitura TMDB nas configurações.");
  const isJwt = token.includes(".");
  const url = isJwt
    ? `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(query)}&language=pt-BR&include_adult=false`
    : `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(query)}&language=pt-BR&include_adult=false&api_key=${encodeURIComponent(token)}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (isJwt) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`TMDB respondeu ${response.status}`);
  const data = (await response.json()) as { results: TmdbItem[] };
  return data.results.filter((item) => item.media_type === "movie" || item.media_type === "tv");
}

export const titleFor = (item: TmdbItem) => item.title || item.name || "Sem título";
export const yearFor = (item: TmdbItem) => (item.release_date || item.first_air_date || "").slice(0, 4);
export const streamUrl = (settings: Settings, stream: Stream) => `${cleanBase(settings.apiBase)}${stream.playback_url}`;
export const bytes = (value: number) => `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
