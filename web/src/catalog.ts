import { notifyUnauthorized, type MediaType, type Settings } from "./api";
import {
  CHRISTMAS_CURATED_MOVIES,
  HERO_CHRISTMAS_IDS,
  isFamilyChristmasSafe,
  resolveAvailableChristmasIds,
  runWithConcurrency,
  type CatalogStatsPayload,
} from "./christmas";

export type SearchFilter = "all" | "tv" | "movie" | "anime";

export type ApiKeys = Pick<Settings, "tmdbToken" | "fanartKey" | "omdbKey" | "tvmazeKey">;

export type UnifiedEpisode = {
  seasonNumber: number;
  episodeNumber: number;
  name: string;
  overview: string;
  thumbnailUrl: string | null;
  airDate?: string;
  runtimeMinutes?: number | null;
  source: "tvmaze" | "tmdb" | "fallback";
};

export type UnifiedSeason = {
  seasonNumber: number;
  name: string;
  episodeCount: number;
  episodes: UnifiedEpisode[];
};

export type UnifiedTitle = {
  id: number;
  mediaType: MediaType;
  title: string;
  originalTitle?: string;
  overview: string;
  year: string;
  yearLabel: string;
  runtimeMinutes: number | null;
  runtimeLabel: string;
  genres: string[];
  posterUrl: string | null;
  backdropUrl: string | null;
  logoUrl: string | null;
  imdbId: string | null;
  tvdbId: number | null;
  imdbRating: string | null;
  imdbRatingSource: "omdb" | "tmdb" | null;
  voteAverage: number | null;
  tagline?: string;
  isAnime?: boolean;
  seasons: UnifiedSeason[];
  enriched: boolean;
  progress?: number;
  episodeLabel?: string;
};

export type HomeCatalogRow = { key: string; title: string; items: UnifiedTitle[] };
export type HomeCatalog = {
  featured: UnifiedTitle | null;
  heroSlides: UnifiedTitle[];
  continueWatching: UnifiedTitle[];
  myList: UnifiedTitle[];
  christmasMovies: UnifiedTitle[];
  sciFiAdventure: UnifiedTitle[];
  rows: HomeCatalogRow[];
};

export type WatchEntry = {
  id: number;
  mediaType: MediaType;
  title: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  logoUrl: string | null;
  year: string;
  progress: number;
  positionSeconds?: number;
  durationSeconds?: number;
  season?: number;
  episode?: number;
  streamId?: string;
  episodeLabel?: string;
  user?: string;
  isAnime?: boolean;
  at: number;
};

export type ListEntry = {
  id: number;
  mediaType: MediaType;
  title: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  logoUrl: string | null;
  year: string;
  isAnime?: boolean;
  at: number;
};

function searchKey(value: string | undefined): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function searchTokens(value: string | undefined): string[] {
  return searchKey(value).split(" ").filter(Boolean);
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = previous[j];
      previous[j] = a[i - 1] === b[j - 1]
        ? diagonal
        : Math.min(diagonal, previous[j - 1], above) + 1;
      diagonal = above;
    }
  }
  return previous[b.length];
}

function tokenMatchScore(queryToken: string, titleTokens: string[]): number {
  return titleTokens.reduce((best, titleToken) => {
    if (titleToken === queryToken || titleToken.includes(queryToken) || queryToken.includes(titleToken)) return 1;
    if (queryToken.length >= 5 && titleToken.length >= 5) {
      const distance = editDistance(queryToken, titleToken);
      return Math.max(best, distance <= 2 ? 0.8 : 0);
    }
    return best;
  }, 0);
}

/** Rank complete title matches above broad TMDB results and tolerate small typos. */
function searchRank(item: UnifiedTitle, query: string, filter: SearchFilter): number {
  const q = searchKey(query);
  const title = searchKey(item.title);
  const original = searchKey(item.originalTitle);
  const values = [title, original].filter(Boolean);
  const exact = values.some((value) => value === q);
  const starts = values.some((value) => value.startsWith(q));
  const contains = values.some((value) => value.includes(q));
  const queryTokens = searchTokens(query);
  const tokenCoverage = Math.max(
    ...values.map((value) => {
      const tokens = searchTokens(value);
      return queryTokens.length
        ? queryTokens.reduce((sum, token) => sum + tokenMatchScore(token, tokens), 0) / queryTokens.length
        : 0;
    }),
    0,
  );
  const missingTokens = Math.max(0, queryTokens.length - Math.round(tokenCoverage * queryTokens.length));
  const typePenalty = filter === "tv" && item.mediaType !== "tv" || filter === "movie" && item.mediaType !== "movie" ? 20 : 0;
  const animePenalty = filter === "anime" && !item.isAnime ? 100 : 0;
  const titlePenalty = exact ? 0 : tokenCoverage >= 0.99 ? 4 : starts ? 10 : contains ? 20 : 40;
  return titlePenalty + missingTokens * 35 + Math.round((1 - tokenCoverage) * 10) + typePenalty + animePenalty;
}

// All external APIs are called through same-origin worker proxies (keys stay on the server).
const TMDB_BASE = "/api/tmdb";
const TMDB_IMG = "https://image.tmdb.org/t/p";
const FANART_BASE = "/api/fanart";
const OMDB_BASE = "/api/omdb";
const TVMAZE_BASE = "/api/tvmaze";

async function fetchAnimeCanonicalTitle(query: string): Promise<string | null> {
  const normalized = query.replace(/shipudden/gi, "shippuden").trim();
  try {
    const response = await fetch(`/api/anime/resolve?q=${encodeURIComponent(normalized)}`, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    checkSession(response);
    if (!response.ok) return null;
    const data = (await response.json()) as { titles?: unknown };
    const titles = Array.isArray(data.titles)
      ? data.titles.filter((title): title is string => typeof title === "string" && title.trim().length > 0)
      : [];
    return titles[0] || normalized;
  } catch {
    return normalized !== query.trim() ? normalized : null;
  }
}

// Search ranking and anime canonicalization changed; invalidate results produced by v1.
const CACHE_PREFIX = "samflix:cache:v2:";
const TTL = {
  search: 30 * 60 * 1000, // 30m
  discover: 60 * 60 * 1000, // 1h
  detail: 24 * 60 * 60 * 1000, // 24h
  fanartHit: 7 * 24 * 60 * 60 * 1000, // 7d
  fanartMiss: 24 * 60 * 60 * 1000, // 24h
  omdbHit: 7 * 24 * 60 * 60 * 1000, // 7d
  omdbMiss: 6 * 60 * 60 * 1000, // 6h
  tvmazeHit: 24 * 60 * 60 * 1000, // 24h
  tvmazeMiss: 6 * 60 * 60 * 1000, // 6h
};

const GENRE_MAP_PT: Record<number, string> = {
  28: "Ação",
  12: "Aventura",
  16: "Animação",
  35: "Comédia",
  80: "Crime",
  99: "Documentário",
  18: "Drama",
  10751: "Família",
  14: "Fantasia",
  36: "História",
  27: "Terror",
  10402: "Música",
  9648: "Mistério",
  10749: "Romance",
  878: "Ficção científica",
  10770: "Cinema TV",
  53: "Suspense",
  10752: "Guerra",
  37: "Faroeste",
  10759: "Ação e Aventura",
  10762: "Infantil",
  10763: "Notícias",
  10764: "Reality",
  10765: "Sci-Fi e Fantasia",
  10766: "Novela",
  10767: "Talk Show",
  10768: "Guerra e Política",
};

type CacheEntry<T> = { v: T; exp: number };
const memoryCache = new Map<string, CacheEntry<unknown>>();
const preloadedImages = new Set<string>();

function readCache<T>(key: string): T | undefined {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const now = Date.now();
  const mem = memoryCache.get(fullKey);
  if (mem) {
    if (mem.exp > now) return mem.v as T;
    memoryCache.delete(fullKey);
  }
  try {
    const raw = localStorage.getItem(fullKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (parsed && typeof parsed.exp === "number" && parsed.exp > now) {
      memoryCache.set(fullKey, parsed);
      return parsed.v;
    }
    localStorage.removeItem(fullKey);
  } catch {
    return undefined;
  }
  return undefined;
}

function writeCache<T>(key: string, value: T, ttlMs: number): void {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const entry: CacheEntry<T> = { v: value, exp: Date.now() + ttlMs };
  memoryCache.set(fullKey, entry);
  try {
    localStorage.setItem(fullKey, JSON.stringify(entry));
  } catch {
    // Evict expired or oldest samflix cache entries if quota is hit
    try {
      const keys: { k: string; exp: number }[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(CACHE_PREFIX)) continue;
        let exp = 0;
        try {
          exp = (JSON.parse(localStorage.getItem(k) || "{}") as CacheEntry<unknown>).exp || 0;
        } catch {
          exp = 0;
        }
        keys.push({ k, exp });
      }
      keys.sort((a, b) => a.exp - b.exp);
      for (let i = 0; i < Math.ceil(keys.length / 3); i += 1) {
        localStorage.removeItem(keys[i].k);
      }
      localStorage.setItem(fullKey, JSON.stringify(entry));
    } catch {
      // Ignore persistent storage failures
    }
  }
}

export function clearCatalogCache(): number {
  memoryCache.clear();
  let removed = 0;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) {
      localStorage.removeItem(k);
      removed += 1;
    }
  } catch {
    return removed;
  }
  return removed;
}

export function getCacheStats(): { entries: number; memoryEntries: number } {
  let entries = 0;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX)) entries += 1;
    }
  } catch {
    entries = memoryCache.size;
  }
  return { entries, memoryEntries: memoryCache.size };
}

export function preloadImage(url: string | null | undefined, priority: "high" | "low" = "low"): void {
  if (!url || preloadedImages.has(url) || typeof Image === "undefined") return;
  preloadedImages.add(url);
  const img = new Image();
  img.decoding = "async";
  img.fetchPriority = priority;
  img.src = url;
}

export const tmdbPoster = (path: string | null | undefined, size: "w342" | "w500" | "w780" = "w500") =>
  path ? `${TMDB_IMG}/${size}${path}` : null;

export const tmdbBackdrop = (path: string | null | undefined, size: "w342" | "w780" | "w1280" | "original" = "w1280") =>
  path ? `${TMDB_IMG}/${size}${path}` : null;

function stripHtml(input: string | null | undefined): string {
  if (!input) return "";
  return input.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

export function formatRuntime(minutes: number | null | undefined, mediaType: MediaType): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) {
    return mediaType === "tv" ? "Série" : "Duração N/D";
  }
  if (mediaType === "tv" || minutes < 60) {
    return `${Math.round(minutes)} min`;
  }
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m > 0 ? `${h}h ${m} min` : `${h}h`;
}

function normalizeRating(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str || str.toUpperCase() === "N/A") return null;
  const num = Number.parseFloat(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `${num.toFixed(1)}/10`;
}

function checkSession(res: Response) {
  if (res.status === 401) {
    notifyUnauthorized();
    throw new Error("Sessão expirada. Entre novamente.");
  }
}

export class CatalogHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function tmdbFetch<T>(path: string, params: Record<string, string>, _token: string): Promise<T> {
  const qs = new URLSearchParams({ language: "pt-BR", ...params });
  return fetch(`${TMDB_BASE}${path}?${qs.toString()}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  }).then(async (res) => {
    checkSession(res);
    if (!res.ok) throw new CatalogHttpError(`Catálogo respondeu ${res.status}`, res.status);
    return (await res.json()) as T;
  });
}

type TmdbSummaryRaw = {
  id: number;
  adult?: boolean;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  genre_ids?: number[];
};

type TmdbDetailRaw = TmdbSummaryRaw & {
  runtime?: number | null;
  episode_run_time?: number[];
  last_air_date?: string | null;
  in_production?: boolean;
  status?: string;
  tagline?: string;
  genres?: { id: number; name: string }[];
  external_ids?: {
    imdb_id?: string | null;
    tvdb_id?: number | null;
  };
  seasons?: {
    id: number;
    season_number: number;
    name: string;
    episode_count: number;
    air_date?: string | null;
  }[];
};

type TmdbSeasonRaw = {
  season_number: number;
  name: string;
  episodes?: {
    episode_number: number;
    name: string;
    overview: string;
    still_path?: string | null;
    air_date?: string | null;
    runtime?: number | null;
  }[];
};

function isAnimeRaw(raw: TmdbSummaryRaw | TmdbDetailRaw): boolean {
  const lang = (raw.original_language || "").toLowerCase();
  const gids = raw.genre_ids || ("genres" in raw && raw.genres ? raw.genres.map((g) => g.id) : []);
  return lang === "ja" && gids.includes(16);
}

function mapSummary(raw: TmdbSummaryRaw, fallbackType?: MediaType, forceAnime = false): UnifiedTitle | null {
  const mediaType = (raw.media_type === "movie" || raw.media_type === "tv" ? raw.media_type : fallbackType) || null;
  if (!mediaType) return null;
  const title = raw.title || raw.name || "Sem título";
  const year = (raw.release_date || raw.first_air_date || "").slice(0, 4);
  const vote = typeof raw.vote_average === "number" && raw.vote_average > 0 ? raw.vote_average : null;
  return {
    id: raw.id,
    mediaType,
    title,
    originalTitle: raw.original_title || raw.original_name,
    overview: raw.overview || "Sinopse não disponível.",
    year,
    yearLabel: year || "Ano N/D",
    runtimeMinutes: null,
    runtimeLabel: mediaType === "tv" ? "Série" : "Filme",
    genres: (raw.genre_ids || []).map((id) => GENRE_MAP_PT[id]).filter(Boolean).slice(0, 3),
    posterUrl: tmdbPoster(raw.poster_path, "w342"),
    backdropUrl: tmdbBackdrop(raw.backdrop_path, "w780"),
    logoUrl: null,
    imdbId: null,
    tvdbId: null,
    imdbRating: vote ? normalizeRating(vote) : null,
    imdbRatingSource: vote ? "tmdb" : null,
    voteAverage: vote,
    isAnime: forceAnime || isAnimeRaw(raw),
    seasons: [],
    enriched: false,
  };
}

function mapDetail(raw: TmdbDetailRaw, mediaType: MediaType): UnifiedTitle {
  const title = raw.title || raw.name || "Sem título";
  const startYear = (raw.release_date || raw.first_air_date || "").slice(0, 4);
  const endYear = (raw.last_air_date || "").slice(0, 4);
  let yearLabel = startYear || "Ano N/D";
  if (mediaType === "tv" && startYear) {
    if (raw.in_production) yearLabel = `${startYear} - Atual`;
    else if (endYear && endYear !== startYear) yearLabel = `${startYear} - ${endYear}`;
  }
  const runtimeMinutes =
    mediaType === "movie"
      ? raw.runtime || null
      : raw.episode_run_time && raw.episode_run_time.length
        ? raw.episode_run_time[0]
        : null;
  const vote = typeof raw.vote_average === "number" && raw.vote_average > 0 ? raw.vote_average : null;
  const seasons: UnifiedSeason[] = (raw.seasons || [])
    .filter((s) => s.season_number > 0 && s.episode_count > 0)
    .map((s) => ({
      seasonNumber: s.season_number,
      name: s.name || `Temporada ${s.season_number}`,
      episodeCount: s.episode_count,
      episodes: [],
    }));
  return {
    id: raw.id,
    mediaType,
    title,
    originalTitle: raw.original_title || raw.original_name,
    overview: raw.overview || "Sinopse não disponível.",
    year: startYear,
    yearLabel,
    runtimeMinutes,
    runtimeLabel: formatRuntime(runtimeMinutes, mediaType),
    genres: (raw.genres || []).map((g) => g.name).filter(Boolean),
    posterUrl: tmdbPoster(raw.poster_path, "w500"),
    backdropUrl: tmdbBackdrop(raw.backdrop_path, "w780"),
    logoUrl: null,
    imdbId: raw.external_ids?.imdb_id || null,
    tvdbId: raw.external_ids?.tvdb_id || null,
    imdbRating: vote ? normalizeRating(vote) : null,
    imdbRatingSource: vote ? "tmdb" : null,
    voteAverage: vote,
    tagline: raw.tagline,
    isAnime: isAnimeRaw(raw),
    seasons,
    enriched: true,
  };
}

/**
 * Fetch transparent logo (hdmovielogo / hdtvlogo) from Fanart.tv.
 * Movies use tmdb_id; series use tvdb_id.
 */
export async function fetchFanartLogo(
  mediaType: MediaType,
  tmdbId: number,
  tvdbId: number | null,
  fanartKey: string,
): Promise<string | null> {
  const key = fanartKey.trim();
  if (!key) return null;
  const lookupId = mediaType === "movie" ? tmdbId : tvdbId;
  if (!lookupId) return null;

  const cacheKey = `fanart:v2:${mediaType}:${lookupId}`;
  const cached = readCache<string | null>(cacheKey);
  if (cached !== undefined) return cached;

  const endpoint = mediaType === "movie" ? "movies" : "tv";
  const url = `${FANART_BASE}/${endpoint}/${lookupId}`;
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (res.status === 401) {
      notifyUnauthorized();
      return null;
    }
    if (res.status === 503) return null;
    if (!res.ok) {
      writeCache(cacheKey, null, TTL.fanartMiss);
      return null;
    }
    const data = (await res.json()) as Record<string, { url?: string; lang?: string; likes?: string }[] | undefined>;
    const candidates =
      mediaType === "movie"
        ? data.hdmovielogo || data.movielogo || []
        : data.hdtvlogo || data.clearlogo || [];

    const pick = (items: { url?: string; lang?: string; likes?: string }[]) => {
      if (!items.length) return null;
      const scored = [...items]
        .filter((i) => typeof i.url === "string" && i.url.length > 0)
        .sort((a, b) => {
          const langScore = (lang?: string) => (lang === "pt" ? 3 : lang === "en" ? 2 : lang === "" ? 1 : 0);
          const diff = langScore(b.lang) - langScore(a.lang);
          if (diff !== 0) return diff;
          return (Number(b.likes) || 0) - (Number(a.likes) || 0);
        });
      return scored[0]?.url || null;
    };

    const picked = pick(candidates);
    // A versão /preview/ do CDN do Fanart.tv tem ~29 KB contra ~590 KB da original.
    const logo = picked ? picked.replace(/^(https:\/\/assets\.fanart\.tv\/)fanart\//, "$1preview/") : null;
    writeCache(cacheKey, logo, logo ? TTL.fanartHit : TTL.fanartMiss);
    if (logo) preloadImage(logo);
    return logo;
  } catch {
    writeCache(cacheKey, null, TTL.fanartMiss);
    return null;
  }
}

type TmdbLogoRaw = { file_path?: string; iso_639_1?: string | null; vote_average?: number };

/**
 * Fetch a transparent title logo from TMDB (image.tmdb.org, cache longo e arquivo leve).
 * Prefere pt-BR/pt, depois en, depois sem idioma.
 */
export async function fetchTmdbLogo(
  mediaType: MediaType,
  tmdbId: number,
  token: string,
): Promise<string | null> {
  if (!token.trim()) return null;
  const cacheKey = `tmdb:logo:${mediaType}:${tmdbId}`;
  const cached = readCache<string | null>(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const data = await tmdbFetch<{ logos?: TmdbLogoRaw[] }>(
      `/${mediaType}/${tmdbId}/images`,
      { include_image_language: "pt,en,null" },
      token,
    );
    const logos = (data.logos || []).filter((logo) => typeof logo.file_path === "string" && logo.file_path);
    const langScore = (lang?: string | null) => {
      const l = (lang || "").toLowerCase();
      if (l === "pt" || l === "pt-br") return 3;
      if (l === "en") return 2;
      if (l === "") return 1;
      return 0;
    };
    logos.sort((a, b) => {
      const diff = langScore(b.iso_639_1) - langScore(a.iso_639_1);
      if (diff !== 0) return diff;
      return (b.vote_average || 0) - (a.vote_average || 0);
    });
    const best = logos[0]?.file_path || null;
    if (!best) {
      writeCache(cacheKey, null, TTL.fanartMiss);
      return null;
    }
    const url = /\.svg$/i.test(best)
      ? `https://image.tmdb.org/t/p/original${best}`
      : `https://image.tmdb.org/t/p/w500${best}`;
    writeCache(cacheKey, url, TTL.detail);
    return url;
  } catch {
    return null;
  }
}

/**
 * Fetch official IMDb rating (formatted as "X.X/10") from OMDb using imdb_id.
 * Aggressively cached in localStorage to respect daily request limits.
 */
export async function fetchOmdbRating(imdbId: string | null, omdbKey: string): Promise<string | null> {
  const key = omdbKey.trim();
  if (!imdbId || !key) return null;

  const cacheKey = `omdb:${imdbId}`;
  const cached = readCache<string | null>(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${OMDB_BASE}?i=${encodeURIComponent(imdbId)}`;
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (res.status === 401) {
      notifyUnauthorized();
      return null;
    }
    if (res.status === 503) return null;
    if (!res.ok) {
      writeCache(cacheKey, null, TTL.omdbMiss);
      return null;
    }
    const data = (await res.json()) as { Response?: string; imdbRating?: string };
    if (data.Response === "False") {
      writeCache(cacheKey, null, TTL.omdbMiss);
      return null;
    }
    const formatted = normalizeRating(data.imdbRating);
    writeCache(cacheKey, formatted, formatted ? TTL.omdbHit : TTL.omdbMiss);
    return formatted;
  } catch {
    writeCache(cacheKey, null, TTL.omdbMiss);
    return null;
  }
}

type TvMazeEpisodeRaw = {
  season: number;
  number: number | null;
  name?: string;
  summary?: string | null;
  airdate?: string;
  runtime?: number | null;
  image?: { medium?: string; original?: string } | null;
};

/**
 * Fetch all seasons & episodes for a series from TVMaze using imdb_id.
 * Route: /lookup/shows?imdb= -> /shows/{id}/episodes
 * (Public endpoint; does not require an API key.)
 */
export async function fetchTvMazeEpisodes(imdbId: string | null): Promise<UnifiedSeason[] | null> {
  if (!imdbId) return null;

  const cacheKey = `tvmaze:${imdbId}`;
  const cached = readCache<UnifiedSeason[] | null>(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const lookupRes = await fetch(`${TVMAZE_BASE}/lookup/shows?imdb=${encodeURIComponent(imdbId)}`, { credentials: "same-origin" });
    if (lookupRes.status === 401) {
      notifyUnauthorized();
      return null;
    }
    if (!lookupRes.ok) {
      writeCache(cacheKey, null, TTL.tvmazeMiss);
      return null;
    }
    const show = (await lookupRes.json()) as { id?: number };
    if (!show?.id) {
      writeCache(cacheKey, null, TTL.tvmazeMiss);
      return null;
    }

    const epRes = await fetch(`${TVMAZE_BASE}/shows/${show.id}/episodes`, { credentials: "same-origin" });
    if (epRes.status === 401) {
      notifyUnauthorized();
      return null;
    }
    if (!epRes.ok) {
      writeCache(cacheKey, null, TTL.tvmazeMiss);
      return null;
    }
    const episodes = (await epRes.json()) as TvMazeEpisodeRaw[];
    const bySeason = new Map<number, UnifiedEpisode[]>();
    for (const ep of episodes) {
      if (!ep.season || !ep.number) continue;
      const list = bySeason.get(ep.season) || [];
      list.push({
        seasonNumber: ep.season,
        episodeNumber: ep.number,
        name: ep.name || `Episódio ${ep.number}`,
        overview: stripHtml(ep.summary) || "Sinopse não disponível.",
        thumbnailUrl: ep.image?.original || ep.image?.medium || null,
        airDate: ep.airdate,
        runtimeMinutes: ep.runtime || null,
        source: "tvmaze",
      });
      bySeason.set(ep.season, list);
    }

    const seasons: UnifiedSeason[] = [...bySeason.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([seasonNumber, list]) => ({
        seasonNumber,
        name: `Temporada ${seasonNumber}`,
        episodeCount: list.length,
        episodes: list.sort((a, b) => a.episodeNumber - b.episodeNumber),
      }));

    writeCache(cacheKey, seasons.length ? seasons : null, seasons.length ? TTL.tvmazeHit : TTL.tvmazeMiss);
    return seasons.length ? seasons : null;
  } catch {
    writeCache(cacheKey, null, TTL.tvmazeMiss);
    return null;
  }
}

/**
 * Fallback/supplement season episodes from TMDB (PT-BR names/overviews + still_path).
 */
export async function fetchTmdbSeasonEpisodes(
  tmdbId: number,
  seasonNumber: number,
  token: string,
  backdropFallback: string | null,
): Promise<UnifiedEpisode[]> {
  const cacheKey = `tmdb:season:${tmdbId}:${seasonNumber}`;
  const cached = readCache<UnifiedEpisode[]>(cacheKey);
  if (cached) return cached;

  try {
    const data = await tmdbFetch<TmdbSeasonRaw>(`/tv/${tmdbId}/season/${seasonNumber}`, {}, token);
    const list: UnifiedEpisode[] = (data.episodes || []).map((ep) => ({
      seasonNumber,
      episodeNumber: ep.episode_number,
      name: ep.name || `Episódio ${ep.episode_number}`,
      overview: ep.overview || "Sinopse não disponível.",
      thumbnailUrl: tmdbBackdrop(ep.still_path, "w780") || backdropFallback,
      airDate: ep.air_date || undefined,
      runtimeMinutes: ep.runtime || null,
      source: ep.still_path ? "tmdb" : "fallback",
    }));
    writeCache(cacheKey, list, TTL.detail);
    return list;
  } catch {
    return [];
  }
}

/**
 * Merge TVMaze episodes (preferred source) with TMDB fallback thumbnails/metadata for a given season.
 */
export async function getSeasonEpisodes(
  item: UnifiedTitle,
  seasonNumber: number,
  keys: ApiKeys,
): Promise<UnifiedEpisode[]> {
  const existingSeason = item.seasons.find((s) => s.seasonNumber === seasonNumber);
  const tvMazeEps = existingSeason?.episodes || [];

  // If every episode already has a thumbnail, return immediately
  if (tvMazeEps.length > 0 && tvMazeEps.every((e) => e.thumbnailUrl)) {
    return tvMazeEps;
  }

  // Fill missing thumbnails/episodes from TMDB
  const tmdbEps = await fetchTmdbSeasonEpisodes(item.id, seasonNumber, keys.tmdbToken, item.backdropUrl);
  if (!tvMazeEps.length) {
    return tmdbEps;
  }

  const tmdbByNum = new Map(tmdbEps.map((e) => [e.episodeNumber, e]));
  return tvMazeEps.map((ep) => {
    const fb = tmdbByNum.get(ep.episodeNumber);
    return {
      ...ep,
      name: ep.name || fb?.name || `Episódio ${ep.episodeNumber}`,
      overview: ep.overview && ep.overview !== "Sinopse não disponível." ? ep.overview : fb?.overview || "Sinopse não disponível.",
      thumbnailUrl: ep.thumbnailUrl || fb?.thumbnailUrl || item.backdropUrl,
      source: ep.thumbnailUrl ? "tvmaze" : fb?.thumbnailUrl ? "tmdb" : "fallback",
    };
  });
}

async function fetchTmdbDetail(id: number, mediaType: MediaType, token: string): Promise<TmdbDetailRaw> {
  const cacheKey = `tmdb:detail:${mediaType}:${id}`;
  const cached = readCache<TmdbDetailRaw>(cacheKey);
  if (cached) return cached;

  const data = await tmdbFetch<TmdbDetailRaw>(
    `/${mediaType}/${id}`,
    { append_to_response: "external_ids" },
    token,
  );
  // If PT-BR synopsis is empty, fallback once to English overview
  if (!data.overview) {
    try {
      const en = await tmdbFetch<{ overview?: string }>(`/${mediaType}/${id}`, { language: "en-US" }, token);
      if (en.overview) data.overview = en.overview;
    } catch {
      // Keep empty
    }
  }
  writeCache(cacheKey, data, TTL.detail);
  return data;
}

/**
 * Search TMDB using the filter chip (all | tv | movie).
 * Empty query returns trending items for the chosen filter.
 */
export async function searchCatalog(query: string, filter: SearchFilter, keys: ApiKeys): Promise<UnifiedTitle[]> {
  const q = query.trim();
  const cacheKey = q ? `tmdb:search:${filter}:${q.toLowerCase()}` : `tmdb:trending:${filter}`;
  const cached = readCache<UnifiedTitle[]>(cacheKey);
  if (cached) return cached;

  let rows: UnifiedTitle[] = [];
  if (!q) {
    if (filter === "anime") {
      rows = await fetchDiscover(
        "/discover/tv",
        { with_genres: "16", with_original_language: "ja", sort_by: "popularity.desc", include_adult: "false" },
        "tv",
        keys.tmdbToken,
        true,
      );
    } else {
      const path = filter === "all" ? "/trending/all/week" : `/trending/${filter}/week`;
      const data = await tmdbFetch<{ results: TmdbSummaryRaw[] }>(path, {}, keys.tmdbToken);
      rows = (data.results || [])
        .map((raw) => mapSummary(raw, filter === "all" ? undefined : filter))
        .filter((item): item is UnifiedTitle => Boolean(item));
    }
  } else {
    const path = filter === "all" || filter === "anime" ? "/search/multi" : `/search/${filter}`;
    const canonicalQuery = filter === "anime" ? await fetchAnimeCanonicalTitle(q) : null;
    const queries = Array.from(new Set([q, canonicalQuery].filter((value): value is string => Boolean(value?.trim()))));
    const responses = await Promise.all(
      queries.map((query) => tmdbFetch<{ results: TmdbSummaryRaw[] }>(
        path,
        { query, include_adult: "false" },
        keys.tmdbToken,
      )),
    );
    const seen = new Set<string>();
    rows = responses
      .flatMap((data) => data.results || [])
      .map((raw) => mapSummary(raw, filter === "all" || filter === "anime" ? undefined : filter))
      .filter((item): item is UnifiedTitle => {
        if (!item || seen.has(`${item.mediaType}:${item.id}`)) return false;
        seen.add(`${item.mediaType}:${item.id}`);
        return true;
      });
    if (filter === "anime") rows = rows.filter((item) => item.isAnime);
    rows.sort((a, b) => searchRank(a, canonicalQuery || q, filter) - searchRank(b, canonicalQuery || q, filter));
  }

  writeCache(cacheKey, rows, TTL.search);
  return rows;
}

/**
 * Unified resolver: accepts a title name (`query`) or TMDB ID (`id`) and returns
 * a single enriched UnifiedTitle combining TMDB (+ external_ids), Fanart.tv logo,
 * OMDb IMDb rating (X.X/10), and TVMaze seasons/episodes for series.
 */
export async function resolveCatalogTitle(
  input: { id?: number; query?: string; mediaType?: MediaType },
  keys: ApiKeys,
  options?: { includeEpisodes?: boolean; imageQuality?: "card" | "detail"; includeLogo?: boolean },
): Promise<UnifiedTitle | null> {
  let id = input.id;
  let mediaType = input.mediaType;

  if (!id && input.query?.trim()) {
    const results = await searchCatalog(input.query.trim(), mediaType || "all", keys);
    const first = results[0];
    if (!first) return null;
    id = first.id;
    mediaType = first.mediaType;
  }

  if (!id) return null;

  // Start the TMDB logo fetch in parallel with the detail fetch (no dependency).
  let earlyLogoPromise: Promise<string | null> | null = mediaType
    ? fetchTmdbLogo(mediaType, id, keys.tmdbToken)
    : null;

  // Resolve mediaType if caller only passed an id
  let detailRaw: TmdbDetailRaw | null = null;
  if (mediaType) {
    try {
      detailRaw = await fetchTmdbDetail(id, mediaType, keys.tmdbToken);
    } catch (error) {
      if (error instanceof CatalogHttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  } else {
          try {
        detailRaw = await fetchTmdbDetail(id, "movie", keys.tmdbToken);
        mediaType = "movie";
        if (!earlyLogoPromise) earlyLogoPromise = fetchTmdbLogo("movie", id, keys.tmdbToken);
      } catch (firstErr) {
      if (!(firstErr instanceof CatalogHttpError && firstErr.status === 404)) {
        throw firstErr;
      }
              try {
          detailRaw = await fetchTmdbDetail(id, "tv", keys.tmdbToken);
          mediaType = "tv";
          if (!earlyLogoPromise) earlyLogoPromise = fetchTmdbLogo("tv", id, keys.tmdbToken);
        } catch (secondErr) {
        if (secondErr instanceof CatalogHttpError && secondErr.status === 404) {
          return null;
        }
        throw secondErr;
      }
    }
  }

  const unified = mapDetail(detailRaw, mediaType);
  if (options?.imageQuality === "card") {
    unified.posterUrl = tmdbPoster(detailRaw.poster_path, "w342");
    unified.backdropUrl = tmdbBackdrop(detailRaw.backdrop_path, "w342");
  }
  preloadImage(unified.backdropUrl);

  const includeEpisodes = options?.includeEpisodes ?? true;

  // Run TMDB logo (CDN cacheável e leve), OMDb and TVMaze in parallel using TMDB external_ids.
  // Fanart.tv (preview) is only the fallback when TMDB has no logo.
  const tmdbLogoPromise = earlyLogoPromise ?? fetchTmdbLogo(unified.mediaType, unified.id, keys.tmdbToken);
  const logoPromise = options?.includeLogo === false
    ? Promise.resolve(null)
    : tmdbLogoPromise.then(
        (tmdbLogo) => tmdbLogo || fetchFanartLogo(unified.mediaType, unified.id, unified.tvdbId, keys.fanartKey),
      );
  const [logoUrl, omdbRating, tvMazeSeasons] = await Promise.all([
    logoPromise,
    fetchOmdbRating(unified.imdbId, keys.omdbKey),
    includeEpisodes && unified.mediaType === "tv" ? fetchTvMazeEpisodes(unified.imdbId) : Promise.resolve(null),
  ]);

  unified.logoUrl = logoUrl;
  if (omdbRating) {
    unified.imdbRating = omdbRating;
    unified.imdbRatingSource = "omdb";
  }

  if (tvMazeSeasons && tvMazeSeasons.length > 0) {
    // Merge TVMaze episodes with TMDB season count/names safely
    const tmdbSeasonNames = new Map(unified.seasons.map((s) => [s.seasonNumber, s.name]));
    unified.seasons = tvMazeSeasons.map((s) => ({
      ...s,
      name: tmdbSeasonNames.get(s.seasonNumber) || s.name,
    }));
  }

  return unified;
}

export async function fetchDiscover(
  path: string,
  params: Record<string, string>,
  mediaType: MediaType,
  token: string,
  forceAnime = false,
): Promise<UnifiedTitle[]> {
  const key = `tmdb:discover:${path}:${JSON.stringify(params)}:${forceAnime ? "a" : "n"}`;
  const cached = readCache<UnifiedTitle[]>(key);
  if (cached) return cached;

  const data = await tmdbFetch<{ results: TmdbSummaryRaw[] }>(path, params, token);
  const rows = (data.results || [])
    .map((raw) => mapSummary(raw, mediaType, forceAnime))
    .filter((item): item is UnifiedTitle => Boolean(item));
  writeCache(key, rows, TTL.discover);
  return rows;
}

export async function loadCatalogPage(
  tab: "all" | "tv" | "movie" | "anime",
  page: number,
  keys: ApiKeys,
): Promise<{ items: UnifiedTitle[]; hasMore: boolean }> {
  const p = String(Math.max(1, page));
  const base = { sort_by: "popularity.desc", include_adult: "false", page: p };

  if (tab === "anime") {
    const [tvAnimes, movieAnimes] = await Promise.all([
      fetchDiscover("/discover/tv", { with_genres: "16", with_original_language: "ja", ...base }, "tv", keys.tmdbToken, true),
      fetchDiscover("/discover/movie", { with_genres: "16", with_original_language: "ja", ...base }, "movie", keys.tmdbToken, true),
    ]);
    const items: UnifiedTitle[] = [];
    const maxLen = Math.max(tvAnimes.length, movieAnimes.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (tvAnimes[i]) items.push(tvAnimes[i]);
      if (movieAnimes[i]) items.push(movieAnimes[i]);
    }
    return { items, hasMore: items.length > 0 && page < 25 };
  }

  if (tab === "tv") {
    const items = await fetchDiscover(
      "/discover/tv",
      { without_genres: "16", ...base },
      "tv",
      keys.tmdbToken,
    );
    return { items, hasMore: items.length > 0 && page < 25 };
  }

  if (tab === "movie") {
    const items = await fetchDiscover(
      "/discover/movie",
      { without_genres: "16", ...base },
      "movie",
      keys.tmdbToken,
    );
    return { items, hasMore: items.length > 0 && page < 25 };
  }

  const [movies, series, animes] = await Promise.all([
    fetchDiscover("/discover/movie", { without_genres: "16", ...base }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/tv", { without_genres: "16", ...base }, "tv", keys.tmdbToken),
    fetchDiscover("/discover/tv", { with_genres: "16", with_original_language: "ja", ...base }, "tv", keys.tmdbToken, true),
  ]);
  const items: UnifiedTitle[] = [];
  const maxLen = Math.max(movies.length, series.length, animes.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (movies[i]) items.push(movies[i]);
    if (series[i]) items.push(series[i]);
    if (animes[i] && i % 2 === 0) items.push(animes[i]);
  }
  return { items, hasMore: items.length > 0 && page < 25 };
}

export function hydrateLocalEntry(entry: WatchEntry | ListEntry, progress?: number, episodeLabel?: string): UnifiedTitle {
  return {
    id: entry.id,
    mediaType: entry.mediaType,
    title: entry.title,
    overview: "",
    year: entry.year || "",
    yearLabel: entry.year || "",
    runtimeMinutes: null,
    runtimeLabel: entry.mediaType === "tv" ? "Série" : "Filme",
    genres: [],
    posterUrl: entry.posterUrl,
    backdropUrl: entry.backdropUrl,
    logoUrl: entry.logoUrl,
    imdbId: null,
    tvdbId: null,
    imdbRating: null,
    imdbRatingSource: null,
    voteAverage: null,
    isAnime: entry.isAnime,
    seasons: [],
    enriched: false,
    progress,
    episodeLabel,
  };
}

/**
 * Load all home carousels:
 * - Featured Hero Banner (enriched with external_ids + Fanart.tv logo + OMDb rating)
 * - Continuar assistindo (local watch history or TMDB trending fallback)
 * - Minha lista (localStorage saved list or empty/fallback handled cleanly)
 * - Filmes de ficção e aventura (TMDB discover genres 878,12)
 */
export async function loadHomeCatalog(
  keys: ApiKeys,
  watchHistory: WatchEntry[],
  savedList: ListEntry[],
): Promise<HomeCatalog> {
  const genreParams = { sort_by: "popularity.desc", include_adult: "false" };
  const [
    trendingAll,
    trendingMovies,
    trendingSeries,
    animeSeries,
    animeMovies,
    actionMovies,
    comedyMovies,
    dramaMovies,
    horrorMovies,
    sciFiMovies,
    animationMovies,
    christmasMovies,
  ] = await Promise.all([
    searchCatalog("", "all", keys),
    searchCatalog("", "movie", keys),
    searchCatalog("", "tv", keys),
    fetchDiscover("/discover/tv", { with_genres: "16", with_original_language: "ja", ...genreParams }, "tv", keys.tmdbToken, true),
    fetchDiscover("/discover/movie", { with_genres: "16", with_original_language: "ja", ...genreParams }, "movie", keys.tmdbToken, true),
    fetchDiscover("/discover/movie", { with_genres: "28", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/movie", { with_genres: "35", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/movie", { with_genres: "18", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/movie", { with_genres: "27", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/movie", { with_genres: "878,12", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
    fetchDiscover("/discover/movie", { with_genres: "16", without_original_language: "ja", ...genreParams }, "movie", keys.tmdbToken),
    loadChristmasCatalog(keys),
  ]);

  const continueWatching: UnifiedTitle[] = watchHistory.length
    ? watchHistory.slice(0, 12).map((w) => hydrateLocalEntry(w, w.progress, w.episodeLabel))
    : trendingAll.slice(0, 10);

  const myList: UnifiedTitle[] = savedList.map((entry) => hydrateLocalEntry(entry));

  const rows: HomeCatalogRow[] = [
    { key: "trending-movies", title: "Filmes em alta", items: trendingMovies.filter((i) => !i.isAnime).slice(0, 18) },
    { key: "trending-series", title: "Séries em alta", items: trendingSeries.filter((i) => !i.isAnime).slice(0, 18) },
    { key: "anime-series", title: "Animes em alta", items: animeSeries.slice(0, 18) },
    { key: "anime-movies", title: "Filmes de anime", items: animeMovies.slice(0, 18) },
    { key: "action", title: "Ação", items: actionMovies.slice(0, 18) },
    { key: "comedy", title: "Comédia", items: comedyMovies.slice(0, 18) },
    { key: "drama", title: "Drama", items: dramaMovies.slice(0, 18) },
    { key: "scifi", title: "Ficção Científica e Aventura", items: sciFiMovies.slice(0, 18) },
    { key: "horror", title: "Terror", items: horrorMovies.slice(0, 18) },
    { key: "animation", title: "Animação", items: animationMovies.slice(0, 18) },
  ].filter((r) => r.items.length > 0);

  const heroSlides = await loadChristmasHeroSlides(keys, christmasMovies);
  const featured = heroSlides[0] || christmasMovies[0] || trendingAll.find((t) => t.backdropUrl) || null;

  if (featured) {
    preloadImage(featured.backdropUrl);
    preloadImage(featured.logoUrl);
  }

  return {
    featured,
    heroSlides,
    continueWatching,
    myList,
    christmasMovies,
    sciFiAdventure: sciFiMovies.slice(0, 12),
    rows,
  };
}

function upgradeHeroBackdrop(url: string | null): string | null {
  if (!url) return null;
  return url.replace(/\/t\/p\/w(?:342|780)\//, "/t/p/w1280/");
}

export async function loadChristmasHeroSlides(
  keys: ApiKeys,
  availableChristmas: readonly UnifiedTitle[] = [],
  limit = 5,
): Promise<UnifiedTitle[]> {
  const availableSet = new Set(availableChristmas.map((m) => m.id));
  const candidateIds: number[] = [];

  for (const id of HERO_CHRISTMAS_IDS) {
    if (!availableSet.size || availableSet.has(id)) {
      candidateIds.push(id);
    }
  }
  for (const item of availableChristmas) {
    if (candidateIds.length >= limit) break;
    if (!candidateIds.includes(item.id) && item.backdropUrl) {
      candidateIds.push(item.id);
    }
  }

  const targetIds = candidateIds.slice(0, limit);
  const enriched = await runWithConcurrency(targetIds, 3, async (id) => {
    try {
      const title = await resolveCatalogTitle({ id, mediaType: "movie" }, keys, { includeEpisodes: false });
      if (!title) return availableChristmas.find((m) => m.id === id) || null;
      return {
        ...title,
        backdropUrl: upgradeHeroBackdrop(title.backdropUrl),
      };
    } catch {
      return availableChristmas.find((m) => m.id === id) || null;
    }
  });

  return enriched.filter((item): item is UnifiedTitle => Boolean(item && (item.backdropUrl || item.posterUrl)));
}

async function fetchCatalogStats(): Promise<CatalogStatsPayload | null> {
  try {
    const res = await fetch("/api/fenix/api/catalog", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    checkSession(res);
    if (!res.ok) return null;
    return (await res.json()) as CatalogStatsPayload;
  } catch {
    return null;
  }
}

async function checkMovieInCatalog(tmdbId: number, cacheBucket: string): Promise<boolean> {
  const cacheKey = `christmas:avail:${cacheBucket}:${tmdbId}`;
  const cached = readCache<boolean>(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const res = await fetch(`/api/fenix/api/search?tmdb_id=${encodeURIComponent(String(tmdbId))}&type=movie`, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    checkSession(res);
    if (!res.ok) return false;
    const data = (await res.json()) as { available?: boolean };
    const available = data?.available === true;
    writeCache(cacheKey, available, TTL.search);
    return available;
  } catch {
    return false;
  }
}

/**
 * Load the static curated editorial Christmas collection ("Melhores Filmes de Natal").
 * Filters unavailable titles via `/api/fenix/api/catalog` + `/api/fenix/api/search`,
 * then hydrates TMDB metadata in Portuguese while preserving curated order.
 */
export async function loadChristmasCatalog(keys: ApiKeys): Promise<UnifiedTitle[]> {
  let bucket = "none";
  const availableIds = await resolveAvailableChristmasIds(
    {
      fetchCatalogStats: async () => {
        const stats = await fetchCatalogStats();
        if (stats && typeof stats.movies === "number" && stats.movies > 0) {
          bucket = String(stats.updated_at || stats.movies);
        }
        return stats;
      },
      checkMovieAvailable: (tmdbId) => checkMovieInCatalog(tmdbId, bucket),
      concurrency: 6,
    },
    CHRISTMAS_CURATED_MOVIES,
  );

  if (!availableIds.length) return [];

  const resolved = await runWithConcurrency(availableIds, 6, async (id) => {
    try {
      const detail = await fetchTmdbDetail(id, "movie", keys.tmdbToken);
      const genreIds = (detail.genres || []).map((g) => g.id);
      const genreNames = (detail.genres || []).map((g) => g.name);
      if (!isFamilyChristmasSafe({ adult: detail.adult, genreIds, genres: genreNames })) {
        return null;
      }
      const unified = mapDetail(detail, "movie");
      unified.posterUrl = tmdbPoster(detail.poster_path, "w342");
      unified.backdropUrl = tmdbBackdrop(detail.backdrop_path, "w342");
      return unified;
    } catch {
      return null;
    }
  });

  return resolved.filter((item): item is UnifiedTitle => Boolean(item));
}

export type TitleExtras = {
  trailerKey: string | null;
  titledBackdrop: string | null;
  certification: string;
  tagline?: string;
  /** Motivos da classificação indicativa, quando o TMDB informa. */
  contentWarnings?: string[];
  cast: string[];
  directors: string[];
  writers: string[];
  keywords: string[];
};

// Trailers are proxied by the SAMFLIX worker (same-origin, requires session cookie).
export const videoUrl = (key: string) => `/api/video?id=${encodeURIComponent(key)}`;

/**
 * Backdrop in PT-BR with the movie title printed on the image
 * (images?include_image_language=pt,null -> iso_639_1 === "pt").
 */
export async function fetchTitledBackdrop(
  item: { id: number; mediaType: MediaType },
  token: string,
): Promise<string | null> {
  if (!token.trim()) return null;
  const cacheKey = `tmdb:titled2:${item.mediaType}:${item.id}`;
  const cached = readCache<string | null>(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const data = await tmdbFetch<{ backdrops?: { file_path?: string; iso_639_1?: string | null }[] }>(
      `/${item.mediaType}/${item.id}/images`,
      { include_image_language: "pt,null" },
      token,
    );
    const titled = (data.backdrops || []).find((img) => img.iso_639_1 === "pt" && img.file_path);
    const url = titled?.file_path ? tmdbBackdrop(titled.file_path, "w342") : null;
    writeCache(cacheKey, url, TTL.detail);
    return url;
  } catch {
    return null;
  }
}

type TmdbVideoRaw = { key?: string; site?: string; type?: string; iso_639_1?: string | null };

type TmdbExtrasRaw = TmdbDetailRaw & {
  credits?: { cast?: { name?: string }[]; crew?: { name?: string; job?: string }[] };
  keywords?: { keywords?: { name?: string }[]; results?: { name?: string }[] };
  tagline?: string;
  release_dates?: { results?: { iso_3166_1?: string; release_dates?: { certification?: string; descriptors?: string[] }[] }[] };
  content_ratings?: { results?: { iso_3166_1?: string; rating?: string; descriptors?: string[] }[] };
};

/** Sem classificação brasileira no catálogo: não presumir "Livre". */
const UNKNOWN_CERTIFICATION = "N/D";

const EMPTY_EXTRAS: TitleExtras = {
  trailerKey: null,
  titledBackdrop: null,
  certification: UNKNOWN_CERTIFICATION,
  cast: [],
  directors: [],
  writers: [],
  keywords: [],
};

/**
 * Fetch trailer key, age rating, cast/crew and keywords for the Netflix-style
 * hover preview and detail modal. Same selection logic as tmdb/teste-tmdb.html.
 */
export async function fetchTitleExtras(
  item: { id: number; mediaType: MediaType },
  token: string,
): Promise<TitleExtras> {
  if (!token.trim()) return EMPTY_EXTRAS;
  const cacheKey = `tmdb:extras:v2:${item.mediaType}:${item.id}`;
  const cached = readCache<TitleExtras>(cacheKey);
  if (cached) return cached;

  const append = item.mediaType === "movie" ? "credits,keywords,release_dates" : "credits,keywords,content_ratings";
  try {
    const [details, videosPt, videosEn] = await Promise.all([
      tmdbFetch<TmdbExtrasRaw>(`/${item.mediaType}/${item.id}`, { append_to_response: append }, token),
      tmdbFetch<{ results?: TmdbVideoRaw[] }>(`/${item.mediaType}/${item.id}/videos`, { language: "pt-BR" }, token).catch(() => ({ results: [] })),
      tmdbFetch<{ results?: TmdbVideoRaw[] }>(`/${item.mediaType}/${item.id}/videos`, { language: "en-US" }, token).catch(() => ({ results: [] })),
    ]);

    const allVideos = [...(videosPt.results || []), ...(videosEn.results || [])].filter(
      (video) => video.site === "YouTube" && Boolean(video.key),
    );
    const ptVideos = allVideos.filter((video) => video.iso_639_1 === "pt");
    const unknownLanguage = allVideos.filter((video) => video.iso_639_1 === null || video.iso_639_1 === undefined);
    const enVideos = allVideos.filter((video) => video.iso_639_1 === "en");
    const pickBest = (list: TmdbVideoRaw[]) =>
      list.find((video) => video.type === "Clip") ||
      list.find((video) => video.type === "Teaser") ||
      list.find((video) => video.type === "Trailer") ||
      list[0] ||
      null;
    const bestVideo = pickBest(ptVideos) || pickBest(unknownLanguage) || pickBest(enVideos);

    let certification = UNKNOWN_CERTIFICATION;
    let contentWarnings: string[] = [];
    if (item.mediaType === "movie") {
      const brRelease = details.release_dates?.results?.find((entry) => entry.iso_3166_1 === "BR");
      const found = brRelease?.release_dates?.find((entry) => entry.certification?.trim())?.certification?.trim();
      if (found) certification = found;
      contentWarnings = brRelease?.release_dates?.find((entry) => entry.descriptors?.length)?.descriptors ?? [];
    } else {
      const brRating = details.content_ratings?.results?.find((entry) => entry.iso_3166_1 === "BR");
      if (brRating?.rating?.trim()) certification = brRating.rating.trim();
      contentWarnings = brRating?.descriptors ?? [];
    }

    const crew = details.credits?.crew || [];
    const titledBackdrop = await fetchTitledBackdrop(item, token);
    const extras: TitleExtras = {
      trailerKey: bestVideo?.key || null,
      titledBackdrop,
      certification,
      tagline: details.tagline?.trim() || "",
      contentWarnings,
      cast: (details.credits?.cast || []).map((member) => member.name || "").filter(Boolean).slice(0, 12),
      directors: crew.filter((member) => member.job === "Director").map((member) => member.name || "").filter(Boolean),
      writers: crew
        .filter((member) => member.job === "Writer" || member.job === "Screenplay")
        .map((member) => member.name || "")
        .filter(Boolean),
      keywords: (details.keywords?.keywords || details.keywords?.results || [])
        .map((keyword) => keyword.name || "")
        .filter(Boolean)
        .slice(0, 12),
    };
    writeCache(cacheKey, extras, TTL.detail);
    return extras;
  } catch {
    return EMPTY_EXTRAS;
  }
}

/** Pôster sem texto do TMDB (usado no destaque mobile, com o logo por cima). */
export async function fetchTextlessPoster(mediaType: MediaType, tmdbId: number, token: string): Promise<string | null> {
  if (!token.trim()) return null;
  try {
    const data = await tmdbFetch<{ posters?: { file_path?: string }[] }>(`/${mediaType}/${tmdbId}/images`, { include_image_language: "null" }, token);
    const path = data.posters?.[0]?.file_path;
    return path ? `https://image.tmdb.org/t/p/w780${path}` : null;
  } catch {
    return null;
  }
}
