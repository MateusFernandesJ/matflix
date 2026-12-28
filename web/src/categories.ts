/**
 * Genre categories shown on the Stitch "Categorias" screen.
 *
 * TMDB has no "Sobrevivência" genre, so that card maps to Adventure + Drama
 * (movies) and Action & Adventure + Drama (series). The other cards use the
 * TMDB genre IDs for each media type.
 */
export type GenreCategory = {
  slug: string;
  label: string;
  /** `/discover/movie` with_genres value (comma = AND). */
  movieGenres: string;
  /** `/discover/tv` with_genres value (comma = AND). */
  tvGenres: string;
  /** Catalog genre names (pt-BR) used to pick the card backdrop. */
  imageGenres: readonly string[];
  sortBy?: string;
  minVotes?: number;
  /** Quando definido, usa as tendências desse tipo em vez de /discover. */
  trending?: "movie" | "tv";
};

/** Item mínimo do catálogo usado para escolher a arte de cada categoria. */
export type CategoryImageItem = {
  backdropUrl?: string | null;
  posterUrl?: string | null;
  genres?: readonly string[];
};

/** Mapeia cada categoria para a arte do primeiro título que combina com o gênero. */
export function categoryImageMap(items: readonly CategoryImageItem[]): Map<string, string> {
  const images = new Map<string, string>();
  const withImage = items.filter((item) => Boolean(item.backdropUrl || item.posterUrl));
  const fallback = withImage.find((item) => item.backdropUrl) || withImage[0];
  for (const category of GENRE_CATEGORIES) {
    const match = withImage.find((item) =>
      (item.genres || []).some((genre) => category.imageGenres.includes(genre)),
    );
    const picked = match || fallback;
    images.set(category.slug, picked ? picked.backdropUrl || picked.posterUrl || "" : "");
  }
  return images;
}

export const GENRE_CATEGORIES: readonly GenreCategory[] = [
  {
    slug: "drama-crime",
    label: "Drama e Crime",
    movieGenres: "18,80",
    tvGenres: "18,80",
    imageGenres: ["Drama", "Crime"],
  },
  {
    slug: "ficcao-cientifica",
    label: "Ficção Científica",
    movieGenres: "878",
    tvGenres: "10765",
    imageGenres: ["Ficção científica", "Sci-Fi e Fantasia"],
  },
  {
    slug: "suspense-misterio",
    label: "Suspense e Mistério",
    movieGenres: "53,9648",
    tvGenres: "9648",
    imageGenres: ["Suspense", "Mistério"],
  },
  {
    slug: "sobrevivencia",
    label: "Sobrevivência",
    movieGenres: "12,18",
    tvGenres: "10759,18",
    imageGenres: ["Aventura", "Drama", "Ação e Aventura"],
  },
  {
    slug: "acao-thrillers",
    label: "Ação e Thrillers",
    movieGenres: "28,53",
    tvGenres: "10759",
    imageGenres: ["Ação", "Suspense", "Ação e Aventura"],
  },
  {
    slug: "aventura-epica",
    label: "Aventura Épica",
    movieGenres: "12,14",
    tvGenres: "10759,10765",
    imageGenres: ["Aventura", "Fantasia", "Ação e Aventura", "Sci-Fi e Fantasia"],
  },
];

/**
 * Atalhos da tela de busca. Cada um consulta o catálogo de verdade:
 * `slug: ""` = tendências da semana; `trending` = tendências de um tipo;
 * os demais usam /discover. O TMDB não tem dados de premiação, por isso os
 * dramas são ordenados pela nota.
 */
export const SEARCH_SHORTCUTS = [
  { slug: "", label: "Destaques" },
  { slug: "dramas-aclamados", label: "Dramas Aclamados" },
  { slug: "acao-suspense", label: "Ação e Suspense" },
  { slug: "ficcao-cientifica", label: "Ficção Científica" },
  { slug: "familia-aventura", label: "Família e Aventura" },
  { slug: "series-em-alta", label: "Séries em Alta" },
] as const;

const SHORTCUT_ONLY_CATEGORIES: readonly GenreCategory[] = [
  {
    slug: "dramas-aclamados",
    label: "Dramas Aclamados",
    movieGenres: "18",
    tvGenres: "18",
    imageGenres: ["Drama"],
    sortBy: "vote_average.desc",
    minVotes: 500,
  },
  {
    slug: "acao-suspense",
    label: "Ação e Suspense",
    movieGenres: "28,53",
    tvGenres: "10759",
    imageGenres: ["Ação", "Suspense"],
  },
  {
    slug: "familia-aventura",
    label: "Família e Aventura",
    movieGenres: "10751,12",
    tvGenres: "10751",
    imageGenres: ["Família", "Aventura"],
  },
  {
    slug: "series-em-alta",
    label: "Séries em Alta",
    movieGenres: "",
    tvGenres: "",
    imageGenres: [],
    trending: "tv",
  },
];

export function searchCategoryBySlug(slug: string): GenreCategory | undefined {
  return categoryBySlug(slug) ?? SHORTCUT_ONLY_CATEGORIES.find((category) => category.slug === slug);
}

export function categoryBySlug(slug: string): GenreCategory | undefined {
  return GENRE_CATEGORIES.find((category) => category.slug === slug);
}
