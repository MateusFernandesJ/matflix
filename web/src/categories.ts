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
};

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

export function categoryBySlug(slug: string): GenreCategory | undefined {
  return GENRE_CATEGORIES.find((category) => category.slug === slug);
}
