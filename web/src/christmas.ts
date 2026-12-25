export type CuratedChristmasEntry = {
  readonly tmdbId: number;
  readonly titlePt: string;
  readonly year: number;
};

export const HERO_CHRISTMAS_IDS: readonly number[] = [
  771, // Esqueceram de Mim (1990)
  508947, // Klaus (2019)
  5255, // O Expresso Polar (2004)
  360920, // O Grinch (2018)
  10719, // Um Duende em Nova York (2003)
];

/**
 * Curadoria editorial fixa de filmes natalinos clássicos e familiares.
 * Prioriza clássicos consagrados, animações, comédias e dramas leves amplamente
 * distribuídos com dublagem pt-BR, excluindo terror, suspense pesado e temas adultos.
 */
export const CHRISTMAS_CURATED_MOVIES: readonly CuratedChristmasEntry[] = [
  { tmdbId: 771, titlePt: "Esqueceram de Mim", year: 1990 },
  { tmdbId: 10719, titlePt: "Um Duende em Nova York", year: 2003 },
  { tmdbId: 508947, titlePt: "Klaus", year: 2019 },
  { tmdbId: 5255, titlePt: "O Expresso Polar", year: 2004 },
  { tmdbId: 8871, titlePt: "O Grinch", year: 2000 },
  { tmdbId: 360920, titlePt: "O Grinch", year: 2018 },
  { tmdbId: 772, titlePt: "Esqueceram de Mim 2: Perdido em Nova York", year: 1992 },
  { tmdbId: 11395, titlePt: "Meu Papai é Noel", year: 1994 },
  { tmdbId: 17979, titlePt: "Os Fantasmas de Scrooge", year: 2009 },
  { tmdbId: 51052, titlePt: "Operação Presente", year: 2011 },
  { tmdbId: 527435, titlePt: "Crônicas de Natal", year: 2018 },
  { tmdbId: 81188, titlePt: "A Origem dos Guardiões", year: 2012 },
  { tmdbId: 10437, titlePt: "O Conto de Natal dos Muppets", year: 1992 },
  { tmdbId: 9279, titlePt: "Um Herói de Brinquedo", year: 1996 },
  { tmdbId: 10510, titlePt: "Milagre na Rua 34", year: 1994 },
  { tmdbId: 1585, titlePt: "A Felicidade Não Se Compra", year: 1946 },
  { tmdbId: 9479, titlePt: "O Estranho Mundo de Jack", year: 1993 },
  { tmdbId: 454467, titlePt: "Noelle", year: 2019 },
  { tmdbId: 654028, titlePt: "Crônicas de Natal: Parte Dois", year: 2020 },
  { tmdbId: 9021, titlePt: "Meu Papai é Noel 2", year: 2002 },
  { tmdbId: 615666, titlePt: "Um Menino Chamado Natal", year: 2021 },
  { tmdbId: 13187, titlePt: "O Natal do Charlie Brown", year: 1965 },
  { tmdbId: 996727, titlePt: "Scrooge: Um Conto de Natal", year: 2022 },
  { tmdbId: 1127269, titlePt: "Aquele Natal", year: 2024 },
];

const EXCLUDED_GENRE_IDS = new Set([27, 53]); // Terror (27), Suspense (53)
const EXCLUDED_GENRE_NAMES = new Set(["terror", "suspense", "horror", "thriller"]);

export function isFamilyChristmasSafe(input: {
  adult?: boolean;
  genreIds?: readonly number[];
  genres?: readonly string[];
}): boolean {
  if (input.adult) return false;
  if (input.genreIds?.some((id) => EXCLUDED_GENRE_IDS.has(id))) return false;
  if (input.genres?.some((g) => EXCLUDED_GENRE_NAMES.has(g.trim().toLowerCase()))) return false;
  return true;
}

export type CatalogStatsPayload = {
  movies?: number;
  series?: number;
  updated_at?: string | null;
};

export type ChristmasAvailabilityDeps = {
  fetchCatalogStats: () => Promise<CatalogStatsPayload | null>;
  checkMovieAvailable: (tmdbId: number) => Promise<boolean>;
  concurrency?: number;
};

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  const runners = Array.from({ length: count }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Filter the curated Christmas movie IDs against the backend catalog availability
 * mechanism (`/api/catalog` + `/api/search?tmdb_id=...&type=movie`), preserving
 * editorial order. When the catalog index is empty (0 movies synced) or the
 * catalog endpoint is unavailable, preserves the curated list so external
 * playback providers remain accessible.
 */
export async function resolveAvailableChristmasIds(
  deps: ChristmasAvailabilityDeps,
  entries: readonly CuratedChristmasEntry[] = CHRISTMAS_CURATED_MOVIES,
): Promise<number[]> {
  const ids = entries.map((entry) => entry.tmdbId);
  let stats: CatalogStatsPayload | null = null;
  try {
    stats = await deps.fetchCatalogStats();
  } catch {
    stats = null;
  }

  const indexedMovies = typeof stats?.movies === "number" ? stats.movies : 0;
  if (indexedMovies <= 0) {
    return ids;
  }

  const flags = await runWithConcurrency(ids, deps.concurrency ?? 6, async (id) => {
    try {
      return await deps.checkMovieAvailable(id);
    } catch {
      return false;
    }
  });

  return ids.filter((_, idx) => flags[idx]);
}
