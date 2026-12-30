import { For, Show, Suspense, batch, createEffect, createMemo, createSignal, lazy, onCleanup, onMount, untrack } from "solid-js";
import Lenis from "lenis";
import { api, bytes, type Episode as ApiEpisode, type Season as ApiSeason, type Settings, type Stream } from "./api";
import {
  clearCatalogCache,
  fetchTitleExtras,
  fetchDiscover,
  hydrateLocalEntry,
  getCacheStats,
  getSeasonEpisodes,
  loadCatalogPage,
  loadChristmasCatalog,
  loadChristmasHeroSlides,
  loadHomeCatalog,
  preloadImage,
  resolveCatalogTitle,
  searchCatalog,
  videoUrl,
  type ApiKeys,
  type HomeCatalog,
  type ListEntry,
  type SearchFilter,
  type TitleExtras,
  type UnifiedEpisode,
  type UnifiedTitle,
  type WatchEntry,
} from "./catalog";
import { ChristmasShowcaseSection } from "./christmas-section";
import { HERO_CHRISTMAS_IDS } from "./christmas";
import { HeroSlider } from "./hero-slider";
import { CatalogHomePage, type CatalogRowSection } from "./catalog-home";
import { MSLogo } from "../../msflix-motion/src/kit/MSLogo";
import { MSLoader } from "../../msflix-motion/src/kit/MSLoader";
import { CatalogNavbar, type CatalogNavId } from "./catalog-nav";
import { searchCategoryBySlug, type GenreCategory } from "./categories";
import { SearchPage } from "./search-page";
import { setTvMode, tvMode } from "./tv/mode";
import { mobileMode } from "./mobile/mode";
import "./mobile/pwa";
import { WatchLoader, startWatchLoading, stopWatchLoading } from "./watch-loader";
import { startTvRemote } from "./tv/remote";
import type { TvNavId, TvRow } from "./tv/screens";
import { TitleLogo } from "./tv/parts";
import { CategoriesPage, HistoryPage, MyListPage } from "./subpages";
import { NetflixCard, ageColor, ageTextColor } from "./cards";
import { DetailModal } from "./detail-modal";
import {
  CheckIcon,
  ClockIcon,
  CloseIcon,
  DropDownIcon,
  HistoryIcon,
  InfoIcon,
  LogoutIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  ThumbsUpIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons";
import {
  continueStorageKey,
  loadPreferredSource,
  myListStorageKey,
  savePreferredSource,
  selectPreferredStream,
  streamKeyFor,
} from "./cache-client";
import { pickDownloadStream, startMovieDownload } from "./download";
import { refreshNativeDownloads, startDownloadWatcher } from "./download-store";
import { LoginScreen, type AuthUser } from "./login";
import { NotFoundPage } from "./not-found";
import { trapDialogFocus } from "./dialog-focus";
import type { PlaybackStartMode } from "./playback-state";
import { contentKindFromMedia, getContentSpec, type ContentKind, type PlaybackUnit } from "./content";
import {
  buildApiStreamsPath,
  buildDetailPath,
  buildSearchPath,
  buildWatchPath,
  commitHistoryPush,
  historyStateForDetail,
  historyStateForWatch,
  parseAppRoute,
  unitFromHistoryState,
  type AppView as View,
  type HistoryState,
  type ParsedRoute,
} from "./routing";

type NavFilter = "all" | "tv" | "movie" | "anime" | "mylist";

const LEGACY_SETTINGS_KEY = "samflix:settings";
const LEGACY_SETTINGS_VERSION_KEY = "samflix:settings-version";

// All API keys live on the backend worker (Worker secrets). The frontend never handles keys.
const SERVER_SETTINGS: Settings = {
  apiBase: "/api/fenix",
  apiKey: "server",
  tmdbToken: "server",
  fanartKey: "server",
  omdbKey: "server",
  tvmazeKey: "server",
};

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function loadSettings(): Settings {
  // Remove any legacy keys saved by older builds in this browser.
  try {
    localStorage.removeItem(LEGACY_SETTINGS_KEY);
    localStorage.removeItem(LEGACY_SETTINGS_VERSION_KEY);
  } catch {
    // Ignore unavailable storage
  }
  return { ...SERVER_SETTINGS };
}

const sameTitle = (a: { id: number; mediaType: string }, b: { id: number; mediaType: string }) =>
  a.id === b.id && a.mediaType === b.mediaType;

const isCompletedMovie = (entry: Pick<WatchEntry, "mediaType" | "progress">) =>
  entry.mediaType === "movie" && (entry.progress ?? 0) >= 0.95;

const pickPreferredStream = (
  streams: Stream[],
  user?: string | null,
  fallbackStreamId?: string,
) => selectPreferredStream(streams, loadPreferredSource(user), fallbackStreamId);

// Carregadas só no celular: o desktop e a TV não baixam esse código.
const MobileHome = lazy(() => import("./mobile/home"));
const MobileSearch = lazy(() => import("./mobile/search"));
const MobileMine = lazy(() => import("./mobile/mine"));
const MobileDetail = lazy(() => import("./mobile/detail"));
const MobileHistory = lazy(() => import("./mobile/history"));
const MobileCategories = lazy(() => import("./mobile/categories"));
const MobileLogin = lazy(() => import("./mobile/login"));

// Player, TV e admin ficam fora do bundle inicial: cada um é baixado só quando necessário.
const Player = lazy(() => import("./player").then((m) => ({ default: m.Player })));
const AdminDashboard = lazy(() => import("./admin").then((m) => ({ default: m.AdminDashboard })));
const TvNavbar = lazy(() => import("./tv/screens").then((m) => ({ default: m.TvNavbar })));
const TvBrowse = lazy(() => import("./tv/screens").then((m) => ({ default: m.TvBrowse })));
const TvMyMsflix = lazy(() => import("./tv/screens").then((m) => ({ default: m.TvMyMsflix })));
const TvDetail = lazy(() => import("./tv/detail").then((m) => ({ default: m.TvDetail })));

const lazyFallback = <div class="lazy-fallback" role="status">Carregando…</div>;

export function App() {
  // Baixa os detalhes antes do primeiro toque, para o vídeo de prévia já ter onde tocar.
  createEffect(() => {
    if (mobileMode()) void MobileDetail.preload();
  });
  const [authStatus, setAuthStatus] = createSignal<"checking" | "unauthenticated" | "authenticated">("checking");
  const [authUser, setAuthUser] = createSignal<AuthUser | null>(null);
  const [catalogReady, setCatalogReady] = createSignal(false);
  const [splashExiting, setSplashExiting] = createSignal(false);
  const [splashFading, setSplashFading] = createSignal(false);
  const [splashLogoIntro, setSplashLogoIntro] = createSignal(false);
  const [splashHidden, setSplashHidden] = createSignal(false);
  let splashTimer: number | undefined;
  onCleanup(() => {
    if (splashTimer) window.clearTimeout(splashTimer);
  });
  const [settings] = createSignal<Settings>(loadSettings());
  const [view, setView] = createSignal<View>("home");
  const [navStack, setNavStack] = createSignal<View[]>(["home"]);
  const [navFilter, setNavFilter] = createSignal<NavFilter>("all");
  const [profileOpen, setProfileOpen] = createSignal(false);

  // Pré-carrega em ociosidade para o primeiro "Assistir" não esperar a rede (e o service worker guardar os chunks).
  createEffect(() => {
    if (authStatus() !== "authenticated") return;
    const tv = tvMode();
    const preload = () => {
      const jobs: Promise<unknown>[] = [Player.preload()];
      if (tv) jobs.push(TvBrowse.preload(), TvDetail.preload());
      // Falha aqui não é fatal: o carregamento é refeito no uso.
      void Promise.all(jobs).catch(() => undefined);
    };
    if (tv || typeof window.requestIdleCallback !== "function") {
      const timer = window.setTimeout(preload, tv ? 0 : 1500);
      onCleanup(() => window.clearTimeout(timer));
    } else {
      const handle = window.requestIdleCallback(preload, { timeout: 4000 });
      onCleanup(() => window.cancelIdleCallback(handle));
    }
  });
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [lenisInstance, setLenisInstance] = createSignal<Lenis | null>(null);
  const [reducedMotion, setReducedMotion] = createSignal(
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [autoplay, setAutoplay] = createSignal(true);
  const [subtitlesPt, setSubtitlesPt] = createSignal(true);

  const [watchHistory, setWatchHistory] = createSignal<WatchEntry[]>([]);
  const [myList, setMyList] = createSignal<ListEntry[]>([]);
  const completedHistory = createMemo(() => watchHistory().filter(isCompletedMovie));

  // Home state
  const [home, setHome] = createSignal<HomeCatalog>({
    featured: null,
    heroSlides: [],
    continueWatching: [],
    myList: [],
    christmasMovies: [],
    sciFiAdventure: [],
    rows: [],
  });
  const [categoryFilter, setCategoryFilter] = createSignal<string>("all");
  const [categoryMenuOpen, setCategoryMenuOpen] = createSignal(false);
  const [homeLoading, setHomeLoading] = createSignal(false);
  const [christmasLoading, setChristmasLoading] = createSignal(false);
  const [homeError, setHomeError] = createSignal("");

  // Infinite catalog state per active tab
  const [infiniteItems, setInfiniteItems] = createSignal<UnifiedTitle[]>([]);
  const [infinitePage, setInfinitePage] = createSignal(0);
  const [infiniteLoading, setInfiniteLoading] = createSignal(false);
  const [infiniteHasMore, setInfiniteHasMore] = createSignal(true);
  let infiniteSentinelEl: HTMLDivElement | undefined;
  let infiniteRequestId = 0;

  // Search state
  const [query, setQuery] = createSignal("");
  const [searchFilter, setSearchFilter] = createSignal<SearchFilter>("all");
  const [searchGenre, setSearchGenre] = createSignal("");
  const [searchResults, setSearchResults] = createSignal<UnifiedTitle[]>([]);
  const [searchLoading, setSearchLoading] = createSignal(false);
  const [searchError, setSearchError] = createSignal("");

  // Detail state
  const [detail, setDetail] = createSignal<UnifiedTitle | null>(null);
  const [detailModal, setDetailModal] = createSignal<UnifiedTitle | null>(null);
  const [detailLoading, setDetailLoading] = createSignal(false);
  const [detailExtras, setDetailExtras] = createSignal<TitleExtras | null>(null);
  const [animeMalId, setAnimeMalId] = createSignal<number | null>(null);
  const [modalMuted, setModalMuted] = createSignal(true);
  const [videoReady, setVideoReady] = createSignal(false);
  const [modalIdle, setModalIdle] = createSignal(false);
  const [likedTitle, setLikedTitle] = createSignal(false);
  const [recommendationsHighlight, setRecommendationsHighlight] = createSignal(false);
  let modalVideoEl: HTMLVideoElement | undefined;
  let modalBackdropEl: HTMLDivElement | undefined;
  let modalScrollTimer: number | undefined;
  let recommendationsHighlightTimer: number | undefined;

  const handleModalScroll = () => {
    if (!modalBackdropEl) return;
    modalBackdropEl.classList.add("is-scrolling");
    window.clearTimeout(modalScrollTimer);
    modalScrollTimer = window.setTimeout(() => {
      modalBackdropEl?.classList.remove("is-scrolling");
    }, 850);
  };
  let modalIdleTimer: number | undefined;
  const [selectedSeason, setSelectedSeason] = createSignal<number>(1);
  const [seasonEpisodes, setSeasonEpisodes] = createSignal<UnifiedEpisode[]>([]);
  const [episodesLoading, setEpisodesLoading] = createSignal(false);
  const [selectedEpisode, setSelectedEpisode] = createSignal<UnifiedEpisode | null>(null);

  // Playback / Fenix Rust API state
  const [streams, setStreams] = createSignal<Stream[]>([]);
  const [streamsLoading, setStreamsLoading] = createSignal(false);
  const [streamMessage, setStreamMessage] = createSignal("");
  const [activePlayer, setActivePlayer] = createSignal<Stream | null>(null);

  const documentLocked = createMemo(() => Boolean(detailModal() || settingsOpen() || activePlayer()));

  createEffect(() => {
    if (!documentLocked() || typeof window === "undefined") return;

    const scrollY = window.scrollY;
    const body = document.body;
    const html = document.documentElement;
    html.classList.add("is-scroll-locked");
    body.classList.add("is-scroll-locked");
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";

    onCleanup(() => {
      html.classList.remove("is-scroll-locked");
      body.classList.remove("is-scroll-locked");
      body.style.removeProperty("top");
      body.style.removeProperty("width");
      window.scrollTo(0, scrollY);
    });
  });
  const [playerStream, setPlayerStream] = createSignal<Stream | null>(null);
  const [playerItem, setPlayerItem] = createSignal<UnifiedTitle | null>(null);
  const [playbackStartMode, setPlaybackStartMode] = createSignal<PlaybackStartMode>("resume");
  const [resumePositionHint, setResumePositionHint] = createSignal<number | null>(null);
  const [episodeSwitching, setEpisodeSwitching] = createSignal(false);
  const [detailEpisodePicked, setDetailEpisodePicked] = createSignal(false);
  let closingPlayer = false;
  let detailRequestId = 0;
  let seasonRequestId = 0;
  let episodeSwitchSeq = 0;

  let pauseLenisRaf = () => {};
  let resumeLenisRaf = () => {};

  createEffect(() => {
    const stream = activePlayer();
    const item = detail();
    if (stream) setPlayerStream(stream);
    if (item) setPlayerItem(item);
  });

  const currentPlayerStream = () => playerStream() || activePlayer();
  const currentPlayerItem = () => playerItem() || detail();

  const playbackLookupTitle = (item: UnifiedTitle): string =>
    item.isAnime ? item.title : item.originalTitle || item.title;

  const apiKeys = createMemo<ApiKeys>(() => ({
    tmdbToken: settings().tmdbToken,
    fanartKey: settings().fanartKey,
    omdbKey: settings().omdbKey,
    tvmazeKey: settings().tvmazeKey,
  }));

  const hasTmdb = createMemo(() => Boolean(settings().tmdbToken.trim()));

  const isInMyList = (item: { id: number; mediaType: string } | null) =>
    item ? myList().some((entry) => sameTitle(entry, item)) : false;

  const toggleMyList = (item: UnifiedTitle) => {
    const exists = isInMyList(item);
    const next: ListEntry[] = exists
      ? myList().filter((e) => !sameTitle(e, item))
      : [
          {
            id: item.id,
            mediaType: item.mediaType,
            title: item.title,
            posterUrl: item.posterUrl,
            backdropUrl: item.backdropUrl,
            logoUrl: item.logoUrl,
            year: item.year,
            isAnime: item.isAnime,
            at: Date.now(),
          },
          ...myList(),
        ].slice(0, 48);
    setMyList(next);
    const listKey = myListStorageKey(authUser()?.user);
    localStorage.setItem(listKey, JSON.stringify(next));
    // Sync Home view row immediately
    setHome((prev) => ({
      ...prev,
      myList: next.map((e) => ({
        id: e.id,
        mediaType: e.mediaType,
        title: e.title,
        overview: "",
        year: e.year,
        yearLabel: e.year,
        runtimeMinutes: null,
        runtimeLabel: e.mediaType === "tv" ? "Série" : "Filme",
        genres: [],
        posterUrl: e.posterUrl,
        backdropUrl: e.backdropUrl,
        logoUrl: e.logoUrl,
        imdbId: null,
        tvdbId: null,
        imdbRating: null,
        imdbRatingSource: null,
        voteAverage: null,
        isAnime: e.isAnime,
        seasons: [],
        enriched: false,
      })),
    }));
  };

  const recordWatch = (
    item: UnifiedTitle,
    opts?: {
      episodeLabel?: string;
      progress?: number;
      positionSeconds?: number;
      durationSeconds?: number;
      season?: number;
      episode?: number;
      stream?: Stream;
    },
  ) => {
    const currentUser = authUser()?.user || "anon";
    const row: WatchEntry = {
      id: item.id,
      mediaType: item.mediaType,
      title: item.title,
      posterUrl: item.posterUrl,
      backdropUrl: item.backdropUrl,
      logoUrl: item.logoUrl,
      year: item.year,
      progress: opts?.progress ?? 0,
      positionSeconds: opts?.positionSeconds,
      durationSeconds: opts?.durationSeconds,
      season: opts?.season,
      episode: opts?.episode,
      episodeLabel: opts?.episodeLabel,
      streamId: opts?.stream ? streamKeyFor(opts.stream) : undefined,
      user: currentUser,
      isAnime: item.isAnime,
      at: Date.now(),
    };
    const next = [row, ...watchHistory().filter((e) => !sameTitle(e, row))].slice(0, 12);
    setWatchHistory(next);
    try {
      localStorage.setItem(continueStorageKey(currentUser), JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
    setHome((prev) => ({
      ...prev,
      continueWatching: next.filter((w) => !isCompletedMovie(w)).map((w) => hydrateLocalEntry(w, w.progress, w.episodeLabel)),
    }));
  };

  const refreshHome = async () => {
    if (!hasTmdb()) {
      setHomeError("Não foi possível iniciar o catálogo.");
      return;
    }
    setHomeLoading(true);
    setHomeError("");
    const keys = apiKeys();
    const genreParams = { sort_by: "popularity.desc", include_adult: "false" };
    try {
      // Phase 1: load trending fallback & primary Christmas hero in parallel so first paint already shows a Christmas classic.
      const [trendingAll, primaryChristmasHero] = await Promise.all([
        searchCatalog("", "all", keys),
        resolveCatalogTitle(
          { id: HERO_CHRISTMAS_IDS[0], mediaType: "movie" },
          keys,
          { includeEpisodes: false },
        )
          .then((item) =>
            item && item.backdropUrl
              ? { ...item, backdropUrl: item.backdropUrl.replace(/\/t\/p\/w(?:342|780)\//, "/t/p/w1280/") }
              : item,
          )
          .catch(() => null),
      ]);

      const activeWatches = watchHistory().filter((w) => !isCompletedMovie(w));
      const continueWatching: UnifiedTitle[] = activeWatches.length
        ? activeWatches.slice(0, 12).map((w) => hydrateLocalEntry(w, w.progress, w.episodeLabel))
        : trendingAll.slice(0, 10);
      const myListEntries: UnifiedTitle[] = myList().map((entry) => hydrateLocalEntry(entry));

      const rows = [
        { key: "trending-movies", title: "Filmes em alta", items: [] as UnifiedTitle[] },
        { key: "trending-series", title: "Séries em alta", items: [] as UnifiedTitle[] },
        { key: "scifi", title: "Ficção Científica e Aventura", items: [] as UnifiedTitle[] },
      ].filter((r) => r.items.length > 0);

      const heroCandidate =
        primaryChristmasHero ||
        trendingAll.find((t) => t.backdropUrl) ||
        continueWatching.find((t) => t.backdropUrl) ||
        trendingAll[0] ||
        continueWatching[0] ||
        null;

      // Release loading screen as soon as the first view is ready.
      setHome((prev) => ({
        featured: heroCandidate,
        heroSlides: heroCandidate ? [heroCandidate] : prev.heroSlides,
        continueWatching,
        myList: myListEntries,
        christmasMovies: prev.christmasMovies,
        sciFiAdventure: [],
        rows,
      }));
      setHomeLoading(false);
      if (!catalogReady()) setCatalogReady(true);

      // Editorial Christmas collection + 5-slide Christmas hero carousel (checked against catalog availability).
      setChristmasLoading(true);
      void loadChristmasCatalog(keys)
        .then(async (christmasMovies) => {
          setHome((prev) => ({ ...prev, christmasMovies }));
          const slides = await loadChristmasHeroSlides(keys, christmasMovies, 5);
          if (slides.length > 0) {
            setHome((prev) => ({
              ...prev,
              featured: slides[0],
              heroSlides: slides,
            }));
          }
        })
        .catch(() => undefined)
        .finally(() => {
          setChristmasLoading(false);
        });

      // Phase 1b: first catalog rows load after the hero and do not block its paint.
      void (async () => {
        try {
          const [trendingMovies, trendingSeries, sciFiMovies] = await Promise.all([
            searchCatalog("", "movie", keys),
            searchCatalog("", "tv", keys),
            fetchDiscover("/discover/movie", { with_genres: "878,12", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
          ]);
          const firstRows = [
            { key: "trending-movies", title: "Filmes em alta", items: trendingMovies.filter((i) => !i.isAnime).slice(0, 18) },
            { key: "trending-series", title: "Séries em alta", items: trendingSeries.filter((i) => !i.isAnime).slice(0, 18) },
            { key: "scifi", title: "Ficção Científica e Aventura", items: sciFiMovies.slice(0, 18) },
          ].filter((r) => r.items.length > 0);
          setHome((prev) => ({ ...prev, sciFiAdventure: sciFiMovies.slice(0, 6), rows: firstRows }));
        } catch {
          // The hero remains usable when a secondary row fails.
        }
      })();

      // Phase 2: load the rest in the background.
      void (async () => {
        try {
          const [animeSeries, animeMovies, actionMovies, comedyMovies, dramaMovies, horrorMovies, animationMovies] =
            await Promise.all([
              fetchDiscover("/discover/tv", { with_genres: "16", with_original_language: "ja", ...genreParams }, "tv", keys.tmdbToken, true),
              fetchDiscover("/discover/movie", { with_genres: "16", with_original_language: "ja", ...genreParams }, "movie", keys.tmdbToken, true),
              fetchDiscover("/discover/movie", { with_genres: "28", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
              fetchDiscover("/discover/movie", { with_genres: "35", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
              fetchDiscover("/discover/movie", { with_genres: "18", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
              fetchDiscover("/discover/movie", { with_genres: "27", without_genres: "16", ...genreParams }, "movie", keys.tmdbToken),
              fetchDiscover("/discover/movie", { with_genres: "16", without_original_language: "ja", ...genreParams }, "movie", keys.tmdbToken),
            ]);
          const extraRows = [
            { key: "anime-series", title: "Animes em alta", items: animeSeries.slice(0, 18) },
            { key: "anime-movies", title: "Filmes de anime", items: animeMovies.slice(0, 18) },
            { key: "action", title: "Ação", items: actionMovies.slice(0, 18) },
            { key: "comedy", title: "Comédia", items: comedyMovies.slice(0, 18) },
            { key: "drama", title: "Drama", items: dramaMovies.slice(0, 18) },
            { key: "horror", title: "Terror", items: horrorMovies.slice(0, 18) },
            { key: "animation", title: "Animação", items: animationMovies.slice(0, 18) },
          ].filter((r) => r.items.length > 0);
          setHome((prev) => {
            const existing = new Set(prev.rows.map((r) => r.key));
            const merged = [...prev.rows];
            for (const r of extraRows) if (!existing.has(r.key)) merged.push(r);
            return { ...prev, rows: merged };
          });
        } catch {
          // Ignore background load errors
        }
      })();
    } catch (error) {
      setHomeError(error instanceof Error ? error.message : "Falha ao carregar catálogo.");
      setHomeLoading(false);
      if (!catalogReady()) setCatalogReady(true);
    }
  };

  let searchRequestId = 0;
  const runSearch = async (text = query(), filter = searchFilter(), genre = searchGenre()) => {
    const requestId = ++searchRequestId;
    const isStale = () => requestId !== searchRequestId;
    // Sem isso, fechar um detalhe (history.back) restauraria a busca antiga.
    if (view() === "search" && window.location.pathname === "/search") {
      historyPort().replaceState({ view: "search" }, buildSearchPath(text, filter, genre));
    }
    if (!hasTmdb()) {
      setSearchError("Não foi possível pesquisar no catálogo.");
      setSearchResults([]);
      return;
    }
    setSearchLoading(true);
    setSearchError("");
    try {
      const category = genre ? searchCategoryBySlug(genre) : undefined;
      if (genre && !category) {
        setSearchResults([]);
        return;
      }
      if (category?.trending) {
        const items = await searchCatalog("", category.trending, apiKeys());
        if (!isStale()) setSearchResults(items);
        return;
      }
      if (category) {
        // Genre browse: TMDB discover per media type, interleaved so movies and series share the grid.
        const keys = apiKeys();
        const params: Record<string, string> = { sort_by: category.sortBy ?? "popularity.desc", include_adult: "false" };
        if (category.minVotes) params["vote_count.gte"] = String(category.minVotes);
        const wantsMovies = filter !== "tv" && filter !== "anime";
        const wantsSeries = filter !== "movie" && filter !== "anime";
        const [movies, series] = await Promise.all([
          wantsMovies
            ? fetchDiscover("/discover/movie", { with_genres: category.movieGenres, ...params }, "movie", keys.tmdbToken)
            : Promise.resolve<UnifiedTitle[]>([]),
          wantsSeries
            ? fetchDiscover("/discover/tv", { with_genres: category.tvGenres, ...params }, "tv", keys.tmdbToken)
            : Promise.resolve<UnifiedTitle[]>([]),
        ]);
        const merged: UnifiedTitle[] = [];
        const seen = new Set<string>();
        const max = Math.max(movies.length, series.length);
        for (let i = 0; i < max; i += 1) {
          for (const item of [movies[i], series[i]]) {
            if (!item) continue;
            const itemKey = `${item.mediaType}:${item.id}`;
            if (seen.has(itemKey)) continue;
            seen.add(itemKey);
            merged.push(item);
          }
        }
        if (!isStale()) setSearchResults(merged);
        return;
      }
      const items = await searchCatalog(text, filter, apiKeys());
      if (!isStale()) setSearchResults(items);
    } catch (error) {
      if (isStale()) return;
      setSearchResults([]);
      setSearchError(error instanceof Error ? error.message : "Pesquisa falhou.");
    } finally {
      if (!isStale()) setSearchLoading(false);
    }
  };

  let searchTimer: number | undefined;
  const handleSearchInput = (value: string) => {
    setQuery(value);
    if (searchGenre()) setSearchGenre("");
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      runSearch(value, searchFilter(), "");
    }, 280);
  };

  const resetSearch = (filter: SearchFilter, genre: string) => {
    window.clearTimeout(searchTimer);
    setQuery("");
    setSearchFilter(filter);
    setSearchGenre(genre);
    void runSearch("", filter, genre);
  };

  const searchHeading = () => {
    if (searchGenre()) return searchCategoryBySlug(searchGenre())?.label || "Resultados";
    return query().trim() ? `Resultados para "${query().trim()}"` : "Suas Recomendações de Busca";
  };

  // Mesmo critério do selo do modal de detalhes: os 10 primeiros das tendências.
  const top10Keys = createMemo(
    () =>
      new Set(
        home()
          .rows.filter((row) => row.key === "trending-movies" || row.key === "trending-series")
          .flatMap((row) => row.items.slice(0, 10))
          .map((item) => `${item.mediaType}:${item.id}`),
      ),
  );
  const isTop10Title = (item: UnifiedTitle) => top10Keys().has(`${item.mediaType}:${item.id}`);

  const historyPort = () => ({
    location: { pathname: window.location.pathname, search: window.location.search },
    state: (window.history.state as HistoryState | null) || null,
    pushState: (state: HistoryState, path: string) => {
      try {
        window.history.pushState(state, "", path);
      } catch {
        // Ignore restricted history API
      }
    },
    replaceState: (state: HistoryState, path: string) => {
      try {
        window.history.replaceState(state, "", path);
      } catch {
        // Ignore restricted history API
      }
    },
  });

  const currentUnitForItem = (item: UnifiedTitle, kind: ContentKind): PlaybackUnit => {
    const spec = getContentSpec(kind);
    if (spec.unitMode === "episodic") {
      return {
        mode: "episodic",
        season: selectedSeason() >= 0 ? selectedSeason() : 1,
        episode: selectedEpisode()?.episodeNumber || 1,
      };
    }
    if (spec.unitMode === "course") {
      return { mode: "course", module: 1, lesson: 1 };
    }
    if (spec.unitMode === "chapter") {
      return { mode: "chapter", chapter: 1 };
    }
    return { mode: "standalone" };
  };

  const scrollPageTo = (target: number | HTMLElement, opts?: { immediate?: boolean }) => {
    const instance = lenisInstance();
    const immediate = opts?.immediate ?? reducedMotion();
    if (instance) {
      instance.resize();
      instance.scrollTo(target, { immediate, force: true });
      return;
    }
    const behavior: ScrollBehavior = immediate ? "auto" : "smooth";
    if (typeof target === "number") {
      window.scrollTo({ top: target, behavior });
    } else {
      target.scrollIntoView({ behavior, block: "start" });
    }
  };

  const goHome = () => {
    setActivePlayer(null);
    closeDetailStateOnly();
    setProfileOpen(false);
    setView("home");
    setNavFilter("all");
    setNavStack(["home"]);
    commitHistoryPush(historyPort(), { view: "home" }, "/");
    if (!home().featured) void refreshHome();
    scrollPageTo(0);
  };

  const openSubpage = (target: "mylist" | "categories" | "history" | "news", path: string) => {
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setView(target);
    setNavStack((prev) => (prev[prev.length - 1] === target ? prev : ([...prev, target] as View[]).slice(-10)));
    commitHistoryPush(historyPort(), { view: target }, path);
    scrollPageTo(0);
  };

  const openMyList = () => openSubpage("mylist", "/minha-lista");
  const openCategories = () => openSubpage("categories", "/categorias");
  const openHistory = () => openSubpage("history", "/historico");
  const openNews = () => openSubpage("news", "/novidades");

  const openCatalogPage = (filter: Exclude<NavFilter, "all" | "mylist">) => {
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setNavFilter(filter);
    setView("catalog");
    setNavStack((prev) => (prev[prev.length - 1] === "catalog" ? prev : ([...prev, "catalog"] as View[]).slice(-10)));
    const path = filter === "movie" ? "/filmes" : filter === "tv" ? "/series" : "/animes";
    commitHistoryPush(historyPort(), { view: "catalog" }, path);
    scrollPageTo(0);
  };

  const goHomeToSection = (anchorId: string) => {
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setNavFilter("all");
    const wasHome = view() === "home";
    if (!wasHome) {
      setView("home");
      setNavStack(["home"]);
      commitHistoryPush(historyPort(), { view: "home" }, "/");
      if (!home().featured) void refreshHome();
    }
    const scrollToTarget = () => {
      const target = document.getElementById(anchorId);
      if (target) scrollPageTo(target);
      else scrollPageTo(0);
    };
    if (wasHome) scrollToTarget();
    else requestAnimationFrame(() => requestAnimationFrame(scrollToTarget));
  };

  const NAV_SECTION_ANCHORS: Record<string, string> = {
    series: "ch-top-series",
    movies: "ch-top-movies",
    news: "ch-next",
  };

  const navigateCatalogNav = (id: CatalogNavId) => {
    setProfileOpen(false);
    if (id === "home") {
      if (view() === "home") scrollPageTo(0);
      else goHome();
      return;
    }
    if (id === "mylist") {
      openMyList();
      return;
    }
    if (id === "categories") {
      openCategories();
      return;
    }
    if (id === "news") {
      openNews();
      return;
    }
    if (id === "series") {
      openCatalogPage("tv");
      return;
    }
    if (id === "movies") {
      openCatalogPage("movie");
      return;
    }
    if (id === "anime") {
      openCatalogPage("anime");
      return;
    }
    const anchor = NAV_SECTION_ANCHORS[id];
    if (anchor) goHomeToSection(anchor);
  };

  const removeHistoryEntry = (entry: WatchEntry) => {
    const next = watchHistory().filter((item) => !sameTitle(item, entry));
    setWatchHistory(next);
    try {
      localStorage.setItem(continueStorageKey(authUser()?.user), JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
    setHome((prev) => ({
      ...prev,
      continueWatching: next
        .filter((item) => !isCompletedMovie(item))
        .map((item) => hydrateLocalEntry(item, item.progress, item.episodeLabel)),
    }));
  };

  const clearWatchHistory = () => {
    setWatchHistory([]);
    try {
      localStorage.setItem(continueStorageKey(authUser()?.user), JSON.stringify([]));
    } catch {
      // Ignore storage quota errors
    }
    setHome((prev) => ({ ...prev, continueWatching: [] }));
  };

  const focusRecommendations = () => {
    window.clearTimeout(recommendationsHighlightTimer);
    setRecommendationsHighlight(true);
    requestAnimationFrame(() => {
      document.querySelector(".detail-recommendations")?.scrollIntoView({
        behavior: reducedMotion() ? "auto" : "smooth",
        block: "center",
      });
    });
    recommendationsHighlightTimer = window.setTimeout(() => setRecommendationsHighlight(false), 1500);
  };

  const closePlayer = () => {
    const st = window.history.state as HistoryState | null;
    const current = detail();

    // Mark that we are closing so the popstate handler does not reopen the player.
    closingPlayer = true;
    episodeSwitchSeq += 1;
    setEpisodeSwitching(false);

    // Unmount immediately instead of waiting for an asynchronous popstate.
    // This also makes the button work for a direct /watch URL with no detail
    // entry behind it.
    setActivePlayer(null);
    setStreams([]);
    if (current) setDetailModal(current);

    if (st?.playing && st?.fromDetail) {
      try {
        window.history.back();
        // Reset the flag after the popstate has been processed.
        window.setTimeout(() => {
          closingPlayer = false;
        }, 0);
        return;
      } catch {
        // Fallback below
      }
    }
    if (current) {
      const kind = contentKindFromMedia(current.mediaType, current.isAnime);
      historyPort().replaceState(
        historyStateForDetail(kind, current.id, false),
        buildDetailPath(kind, current.id, current.title),
      );
    } else {
      historyPort().replaceState({ view: "home" }, "/");
    }
    window.setTimeout(() => {
      closingPlayer = false;
    }, 0);
  };

  const goBack = () => {
    if (activePlayer()) {
      closePlayer();
      return;
    }
    if (detailModal()) {
      closeDetail();
      return;
    }
    const stack = navStack();
    if (stack.length > 1) {
      const nextStack = stack.slice(0, -1);
      const prevView = nextStack[nextStack.length - 1];
      setNavStack(nextStack);
      setView(prevView);
      try {
        window.history.back();
      } catch {
        // Fallback handled
      }
      return;
    }
    setView("home");
  };

  const openPlayer = (stream: Stream, opts?: { skipPush?: boolean; unit?: PlaybackUnit; fromDetail?: boolean }) => {
    setActivePlayer(stream);
    const item = detail();
    if (!item || opts?.skipPush) return;
    const kind = contentKindFromMedia(item.mediaType, item.isAnime);
    const unit = opts?.unit ?? currentUnitForItem(item, kind);
    commitHistoryPush(
      historyPort(),
      historyStateForWatch(kind, item.id, unit, opts?.fromDetail ?? true),
      buildWatchPath(kind, item.id, unit),
    );
  };

  const openSearch = () => {
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setSearchGenre("");
    setView("search");
    setNavStack((prev) =>
      prev[prev.length - 1] === "search" ? prev : ([...prev, "search"] as View[]).slice(-10),
    );
    commitHistoryPush(historyPort(), { view: "search" }, buildSearchPath(query(), searchFilter()));
    runSearch(query(), searchFilter(), "");
    scrollPageTo(0, { immediate: true });
  };

  const openGenreSearch = (category: GenreCategory) => {
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setQuery("");
    setSearchFilter("all");
    setSearchGenre(category.slug);
    setView("search");
    setNavStack((prev) =>
      prev[prev.length - 1] === "search" ? prev : ([...prev, "search"] as View[]).slice(-10),
    );
    commitHistoryPush(historyPort(), { view: "search" }, buildSearchPath("", "all", category.slug));
    void runSearch("", "all", category.slug);
    scrollPageTo(0, { immediate: true });
  };

  const loadSeason = async (item: UnifiedTitle, seasonNum: number, preferredEpisodeNum?: number) => {
    const requestId = ++seasonRequestId;
    setSelectedSeason(seasonNum);
    setEpisodesLoading(true);
    setSelectedEpisode(null);
    setStreams([]);
    setStreamMessage("");
    try {
      const eps = await getSeasonEpisodes(item, seasonNum, apiKeys());
      if (requestId !== seasonRequestId || detail()?.id !== item.id || detail()?.mediaType !== item.mediaType) return;
      setSeasonEpisodes(eps);
      if (eps.length) {
        const picked =
          (preferredEpisodeNum
            ? eps.find((e) => e.episodeNumber === preferredEpisodeNum)
            : undefined) || eps[0];
        setSelectedEpisode(picked);
        for (const ep of eps.slice(0, 5)) preloadImage(ep.thumbnailUrl);
      } else if (preferredEpisodeNum) {
        setSelectedEpisode({
          seasonNumber: seasonNum,
          episodeNumber: preferredEpisodeNum,
          name: `Episódio ${preferredEpisodeNum}`,
          overview: "",
          thumbnailUrl: item.backdropUrl,
          source: "fallback",
        });
      }
    } finally {
      if (requestId === seasonRequestId) setEpisodesLoading(false);
    }
  };

  const stopModalVideo = () => {
    if (modalIdleTimer !== undefined) {
      window.clearTimeout(modalIdleTimer);
      modalIdleTimer = undefined;
    }
    if (modalVideoEl) {
      modalVideoEl.pause();
      modalVideoEl.removeAttribute("src");
      modalVideoEl.load();
    }
    setVideoReady(false);
    setModalIdle(false);
  };

  const closeDetailStateOnly = () => {
    stopWatchLoading();
    window.clearTimeout(modalScrollTimer);
    stopModalVideo();
    setDetailModal(null);
    setDetail(null);
    setDetailExtras(null);
  };

  const closeDetail = () => {
    const st = window.history.state as HistoryState | null;
    if (st?.view === "detail" && !st?.playing && st?.fromCatalog) {
      try {
        window.history.back();
        return;
      } catch {
        // Fallback below
      }
    }
    closeDetailStateOnly();
    setView("home");
    commitHistoryPush(historyPort(), { view: "home" }, "/");
    if (!home().featured) void refreshHome();
  };

  const resetModalIdle = () => {
    setModalIdle(false);
    if (modalIdleTimer !== undefined) window.clearTimeout(modalIdleTimer);
    modalIdleTimer = window.setTimeout(() => setModalIdle(true), 3000);
  };

  const toggleModalMute = () => {
    const next = !modalMuted();
    setModalMuted(next);
    if (modalVideoEl) {
      modalVideoEl.muted = next;
      if (!next) modalVideoEl.play().catch(() => undefined);
    }
    resetModalIdle();
  };

  const loadDetailExtras = async (item: UnifiedTitle) => {
    const extras = await fetchTitleExtras({ id: item.id, mediaType: item.mediaType }, settings().tmdbToken);
    const current = detailModal();
    if (!current || current.id !== item.id || current.mediaType !== item.mediaType) return;
    setDetailExtras(extras);
    if (!extras.trailerKey || !modalVideoEl) return;
    const video = modalVideoEl;
    video.src = videoUrl(extras.trailerKey);
    video.muted = false;
    setModalMuted(false);
    video.load();
    resetModalIdle();
    video.play().catch(() => {
      video.muted = true;
      setModalMuted(true);
      video.play().catch(() => undefined);
    });
  };

  const openDetail = async (
    item: UnifiedTitle,
    autoWatch = false,
    opts?: { skipPush?: boolean; fromCatalog?: boolean; preferredUnit?: PlaybackUnit },
  ) => {
    if (autoWatch) startWatchLoading();
    const requestId = ++detailRequestId;
    episodeSwitchSeq += 1;
    setEpisodeSwitching(false);
    setDetailEpisodePicked(false);
    setProfileOpen(false);
    setActivePlayer(null);
    setPlayerStream(null);
    setPlayerItem(null);
    stopModalVideo();
    const initialKind = contentKindFromMedia(item.mediaType, item.isAnime);
    const fromCatalog = opts?.fromCatalog ?? !detailModal();
    if (!opts?.skipPush) {
      commitHistoryPush(
        historyPort(),
        historyStateForDetail(initialKind, item.id, fromCatalog),
        buildDetailPath(initialKind, item.id, item.title),
      );
    }
    setDetailModal(item);
    setDetail(item);
    setDetailExtras(null);
    setAnimeMalId(null);
    setLikedTitle(false);
    setStreams([]);
    setStreamMessage("");
    setSeasonEpisodes([]);
    setSelectedSeason(1);
    setSelectedEpisode(null);
    setEpisodesLoading(item.mediaType === "tv");
    setDetailLoading(true);
    requestAnimationFrame(() => {
      modalBackdropEl?.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
    });
    if (!autoWatch) {
      void loadDetailExtras(item);
    }

    try {
      const animeQuery = playbackLookupTitle(item);
      const [resolved, animeMeta] = await Promise.all([
        resolveCatalogTitle(
          { id: item.id, mediaType: item.mediaType },
          apiKeys(),
          {
            includeEpisodes: true,
            imageQuality: autoWatch ? "card" : "detail",
            includeLogo: !autoWatch,
          },
        ),
        item.isAnime
          ? api<{ mal_id?: number | null; episode_count?: number | null }>(
              settings(),
              `/api/anime/resolve?q=${encodeURIComponent(animeQuery)}&tmdb_id=${item.id}`,
            ).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (requestId !== detailRequestId) return null;

      // Cards and the hero already have enough data to open the detail/player.
      // Keep that data usable when optional catalog enrichment is unavailable.
      if (!resolved) {
        if (item.mediaType === "tv") setEpisodesLoading(false);
        if (autoWatch) await handleWatch(item, opts?.preferredUnit);
        return item;
      }

      if (animeMeta?.mal_id) {
        setAnimeMalId(animeMeta.mal_id);
      } else if (resolved.isAnime) {
        api<{ mal_id?: number | null; episode_count?: number | null }>(
          settings(),
          `/api/anime/resolve?q=${encodeURIComponent(playbackLookupTitle(resolved))}&tmdb_id=${resolved.id}`,
        )
          .then((m) => {
            if (m?.mal_id) setAnimeMalId(m.mal_id);
          })
          .catch(() => undefined);
      }

      if (resolved.isAnime && resolved.mediaType === "tv" && resolved.seasons.length === 0 && animeMeta?.episode_count) {
        const total = Math.min(animeMeta.episode_count, 500);
        resolved.seasons = [
          {
            seasonNumber: 1,
            name: "Temporada 1",
            episodeCount: total,
            episodes: Array.from({ length: total }, (_, idx) => ({
              seasonNumber: 1,
              episodeNumber: idx + 1,
              name: `Episódio ${idx + 1}`,
              overview: "",
              thumbnailUrl: resolved.backdropUrl,
              source: "fallback" as const,
            })),
          },
        ];
      }
      setDetail(resolved);
      if (detailModal()) setDetailModal(resolved);

      const canonicalKind = contentKindFromMedia(resolved.mediaType, resolved.isAnime);
      const currentSt = window.history.state as HistoryState | null;
      if (!currentSt?.playing && !opts?.skipPush) {
        historyPort().replaceState(
          historyStateForDetail(canonicalKind, resolved.id, currentSt?.fromCatalog ?? fromCatalog),
          buildDetailPath(canonicalKind, resolved.id, resolved.title),
        );
      }

      const savedEntry = watchHistory().find((w) => sameTitle(w, resolved));
      const preferredEpisodeUnit =
        opts?.preferredUnit?.mode === "episodic"
          ? opts.preferredUnit
          : resolved.mediaType === "tv" && savedEntry?.season != null && savedEntry?.episode != null
            ? { mode: "episodic" as const, season: savedEntry.season, episode: savedEntry.episode }
            : undefined;
      const resolvedUnit: PlaybackUnit | undefined =
        resolved.mediaType === "tv" && preferredEpisodeUnit
          ? {
              mode: "episodic",
              season: resolved.seasons.some((s) => s.seasonNumber === preferredEpisodeUnit.season && s.seasonNumber > 0 && s.seasonNumber <= 100)
                ? preferredEpisodeUnit.season
                : resolved.seasons.find((s) => s.seasonNumber > 0 && s.seasonNumber <= 100)?.seasonNumber ?? 1,
              episode: Math.max(1, Math.min(500, preferredEpisodeUnit.episode)),
            }
          : opts?.preferredUnit;
      let playbackUnit = resolvedUnit;

      if (resolved.mediaType === "tv") {
        const firstValidSeason = resolved.seasons.find((s) => s.seasonNumber > 0 && s.seasonNumber <= 100)?.seasonNumber ?? 1;
        const targetSeason =
          resolvedUnit?.mode === "episodic"
            ? (resolved.seasons.some((s) => s.seasonNumber === resolvedUnit.season && s.seasonNumber > 0 && s.seasonNumber <= 100)
                ? resolvedUnit.season
                : firstValidSeason)
            : firstValidSeason;
        const targetEpisode =
          resolvedUnit?.mode === "episodic" ? resolvedUnit.episode : undefined;
        await loadSeason(resolved, targetSeason, targetEpisode);
        if (resolvedUnit?.mode === "episodic") {
          playbackUnit = { ...resolvedUnit, season: targetSeason };
        }
      }
      if (requestId !== detailRequestId) return null;
      if (autoWatch) {
        await handleWatch(resolved, playbackUnit);
      }
      return resolved;
    } catch (error) {
      if (requestId !== detailRequestId) return null;
      setStreamMessage(error instanceof Error ? error.message : "Erro ao carregar detalhes.");
      if (item.mediaType === "tv") setEpisodesLoading(false);
      // A transient TMDB/Fanart/OMDb failure must not make the hero/card appear dead.
      // Playback can still use the title payload that came from the catalog.
      if (autoWatch) await handleWatch(item, opts?.preferredUnit);
      else setDetail(item);
      return null;
    } finally {
      if (requestId === detailRequestId) setDetailLoading(false);
      if (!catalogReady()) setCatalogReady(true);
    }
  };

  const activateTitle = (event: MouseEvent, item: UnifiedTitle, autoWatch = false) => {
    event.preventDefault();
    event.stopPropagation();
    void openDetail(item, autoWatch);
  };

  const fetchContentStreams = async (
    item: UnifiedTitle,
    unit: PlaybackUnit,
  ): Promise<Stream[]> => {
    const kind = contentKindFromMedia(item.mediaType, item.isAnime);
    const apiPath = buildApiStreamsPath(kind, item.id, unit, {
      imdbId: item.imdbId,
      title: playbackLookupTitle(item),
    });
    let data = await api<{ streams: Stream[] }>(settings(), apiPath);
    if (!data.streams.length && item.mediaType === "tv" && !item.isAnime && unit.mode === "episodic") {
      const sData = await api<{ seasons: ApiSeason[] }>(
        settings(),
        `/api/series/${item.id}/seasons`,
      ).catch(() => ({ seasons: [] }));
      const matchedSeason = sData.seasons.find((s) => s.season_number === unit.season);
      if (matchedSeason) {
        const epData = await api<{ episodes: ApiEpisode[] }>(
          settings(),
          `/api/seasons/${matchedSeason.id}/episodes`,
        ).catch(() => ({ episodes: [] }));
        const foundEp = epData.episodes.find((e) => e.episode_number === unit.episode);
        if (foundEp) {
          data = await api<{ streams: Stream[] }>(
            settings(),
            buildApiStreamsPath(
              kind,
              item.id,
              { mode: "episodic", season: unit.season, episode: foundEp.episode_number },
              { imdbId: item.imdbId, title: playbackLookupTitle(item) },
            ),
          );
        }
      }
    }
    return data.streams;
  };

  const downloadMovie = async (target?: UnifiedTitle): Promise<string> => {
    const item = target || detail();
    if (!item) return "";
    if (item.mediaType !== "movie") return "Download disponível apenas para filmes.";
    try {
      const kind = contentKindFromMedia(item.mediaType, item.isAnime);
      const unit = currentUnitForItem(item, kind);
      const found = await fetchContentStreams(item, unit);
      const stream = pickDownloadStream(found);
      if (!stream) return "As fontes disponíveis deste filme não permitem download.";
      const result = await startMovieDownload(settings(), stream, item.title);
      if (result.mode === "app") void refreshNativeDownloads();
      return result.message;
    } catch (error) {
      return error instanceof Error ? error.message : "Não foi possível iniciar o download.";
    }
  };

  const handleWatch = async (
    target?: UnifiedTitle,
    explicitUnit?: PlaybackUnit,
    opts?: { skipPush?: boolean; fromDetail?: boolean },
  ) => {
    const item = target || detail();
    if (!item) return;
    startWatchLoading();
    stopModalVideo();
    if (item.isAnime && !animeMalId()) {
      const animeQuery = playbackLookupTitle(item).trim();
      if (animeQuery) {
        api<{ mal_id?: number | null }>(
          settings(),
          `/api/anime/resolve?q=${encodeURIComponent(animeQuery)}&tmdb_id=${item.id}`,
        )
          .then((m) => {
            if (m?.mal_id) setAnimeMalId(m.mal_id);
          })
          .catch(() => undefined);
      }
    }
    const kind = contentKindFromMedia(item.mediaType, item.isAnime);
    const unit = explicitUnit ?? currentUnitForItem(item, kind);
    const savedWatch = watchHistory().find((w) => sameTitle(w, item));
    const matchesSavedUnit = Boolean(
      savedWatch &&
      (unit.mode !== "episodic" ||
        (savedWatch.season === unit.season && savedWatch.episode === unit.episode)),
    );
    const shouldResume = !detailEpisodePicked();
    const hintSeconds =
      shouldResume &&
      matchesSavedUnit &&
      typeof savedWatch?.positionSeconds === "number" &&
      Number.isFinite(savedWatch.positionSeconds) &&
      savedWatch.positionSeconds > 5 &&
      (savedWatch.progress ?? 0) < 0.95
        ? savedWatch.positionSeconds
        : null;

    setStreamsLoading(true);
    setStreamMessage("");
    setStreams([]);
    try {
      const found = await fetchContentStreams(item, unit);
      setStreams(found);
      if (found.length) {
        setPlaybackStartMode(shouldResume ? "resume" : "beginning");
        setResumePositionHint(hintSeconds);
        openPlayer(pickPreferredStream(found, authUser()?.user, savedWatch?.streamId), {
          skipPush: opts?.skipPush,
          unit,
          fromDetail: opts?.fromDetail ?? true,
        });
      } else {
        stopWatchLoading();
        setStreamMessage(
          unit.mode === "episodic"
            ? `Nenhum arquivo retornado para T${unit.season}:E${unit.episode}.`
            : "Nenhum arquivo disponível para este título no servidor.",
        );
      }
    } catch (error) {
      stopWatchLoading();
      setStreamMessage(error instanceof Error ? error.message : "Não foi possível consultar streams.");
    } finally {
      setStreamsLoading(false);
    }
  };

  const playEpisodeFromPlayer = async (ep: UnifiedEpisode) => {
    const item = detail();
    if (!item) return;
    const reqId = ++episodeSwitchSeq;
    const kind = contentKindFromMedia(item.mediaType, item.isAnime);
    const unit: PlaybackUnit = {
      mode: "episodic",
      season: ep.seasonNumber || selectedSeason(),
      episode: ep.episodeNumber,
    };
    const epLabel = `T${unit.season}:E${unit.episode}`;
    setEpisodeSwitching(true);
    const currentSt = window.history.state as HistoryState | null;
    try {
      const found = await fetchContentStreams(item, unit);
      // Episódio de outra temporada: carrega a lista dela para o "Próximo ep." continuar certo.
      const otherSeason = ep.seasonNumber && ep.seasonNumber !== selectedSeason() ? await getSeasonEpisodes(item, ep.seasonNumber, apiKeys()) : null;
      if (reqId !== episodeSwitchSeq || !activePlayer() || detail()?.id !== item.id) return;
      if (found.length) {
        const chosenStream = pickPreferredStream(found, authUser()?.user);
        batch(() => {
          if (otherSeason) {
            setSelectedSeason(ep.seasonNumber);
            setSeasonEpisodes(otherSeason);
          }
          setSelectedEpisode(ep);
          setDetailEpisodePicked(false);
          setStreams(found);
          setPlaybackStartMode("beginning");
          setResumePositionHint(null);
          setActivePlayer(chosenStream);
          setEpisodeSwitching(false);
        });
        recordWatch(item, {
          episodeLabel: epLabel,
          progress: 0,
          positionSeconds: 0,
          season: unit.season,
          episode: ep.episodeNumber,
          stream: chosenStream,
        });
        historyPort().replaceState(
          historyStateForWatch(kind, item.id, unit, Boolean(currentSt?.fromDetail)),
          buildWatchPath(kind, item.id, unit),
        );
      } else {
        setEpisodeSwitching(false);
        setActivePlayer(null);
        setStreamMessage(`Nenhum arquivo retornado para ${epLabel}.`);
      }
    } catch (error) {
      if (reqId !== episodeSwitchSeq) return;
      setEpisodeSwitching(false);
      setActivePlayer(null);
      setStreamMessage(error instanceof Error ? error.message : "Erro ao carregar próximo episódio.");
    }
  };

  const openRouteTarget = async (route: ParsedRoute, opts?: { fromPopState?: boolean }) => {
    if (route.view === "notfound") {
      setActivePlayer(null);
      closeDetailStateOnly();
      setView("notfound");
      return;
    }
    if (route.view === "admin") {
      setActivePlayer(null);
      closeDetailStateOnly();
      if (authUser()?.isAdmin) {
        setView("admin");
      } else {
        setView("home");
        historyPort().replaceState({ view: "home" }, "/");
      }
      return;
    }
    if (route.view === "search") {
      setActivePlayer(null);
      closeDetailStateOnly();
      setView("search");
      const nextGenre = route.genre || "";
      const nextFilter = (["all", "tv", "movie", "anime"].includes(route.filter) ? route.filter : "all") as SearchFilter;
      if (route.query !== query() || nextFilter !== searchFilter() || nextGenre !== searchGenre() || searchResults().length === 0) {
        setQuery(route.query);
        setSearchFilter(nextFilter);
        setSearchGenre(nextGenre);
        void runSearch(route.query, nextFilter, nextGenre);
      }
      return;
    }
    if (route.view === "mylist" || route.view === "categories" || route.view === "history" || route.view === "news") {
      setActivePlayer(null);
      closeDetailStateOnly();
      setProfileOpen(false);
      setView(route.view);
      scrollPageTo(0, { immediate: true });
      return;
    }
    if (route.view === "home") {
      setActivePlayer(null);
      closeDetailStateOnly();
      setView("home");
      setNavFilter("all");
      return;
    }
    if (route.view === "catalog") {
      setActivePlayer(null);
      closeDetailStateOnly();
      setProfileOpen(false);
      setNavFilter(route.filter);
      setView("catalog");
      scrollPageTo(0, { immediate: true });
      return;
    }
    if (!route.implemented) {
      setActivePlayer(null);
      closeDetailStateOnly();
      setView("notfound");
      return;
    }

    const spec = getContentSpec(route.kind);
    if (!spec.tmdbType) {
      setActivePlayer(null);
      closeDetailStateOnly();
      setView("notfound");
      return;
    }

    setView("home");
    const existing = detail();
    const sameLoaded = existing && existing.id === route.id && existing.mediaType === spec.tmdbType;

    if (route.view === "detail") {
      if (activePlayer()) setActivePlayer(null);
      if (sameLoaded && opts?.fromPopState) {
        setDetailModal(existing);
        return;
      }
      const placeholder: UnifiedTitle = {
        id: route.id,
        mediaType: spec.tmdbType,
        title: existing?.id === route.id ? existing.title : "Carregando...",
        overview: "",
        year: "",
        yearLabel: "",
        runtimeMinutes: null,
        runtimeLabel: spec.label,
        genres: [],
        posterUrl: null,
        backdropUrl: null,
        logoUrl: null,
        imdbId: null,
        tvdbId: null,
        imdbRating: null,
        imdbRatingSource: null,
        voteAverage: null,
        isAnime: spec.isAnime,
        seasons: [],
        enriched: false,
      };
      const resolved = await openDetail(sameLoaded ? existing : placeholder, false, {
        skipPush: true,
        fromCatalog: false,
      });
      if (resolved && !opts?.fromPopState) {
        const canonicalKind = contentKindFromMedia(resolved.mediaType, resolved.isAnime);
        historyPort().replaceState(
          historyStateForDetail(canonicalKind, resolved.id, false),
          buildDetailPath(canonicalKind, resolved.id, resolved.title),
        );
      }
      return;
    }

    if (route.view === "watch") {
      const sameUnit =
        route.unit.mode !== "episodic" ||
        (selectedSeason() === route.unit.season &&
          selectedEpisode()?.episodeNumber === route.unit.episode);
      if (sameLoaded && sameUnit && opts?.fromPopState && streams().length > 0) {
        setDetailModal(existing);
        setActivePlayer(pickPreferredStream(streams(), authUser()?.user));
        return;
      }
      const placeholder: UnifiedTitle = {
        id: route.id,
        mediaType: spec.tmdbType,
        title: existing?.id === route.id ? existing.title : "Carregando...",
        overview: "",
        year: "",
        yearLabel: "",
        runtimeMinutes: null,
        runtimeLabel: spec.label,
        genres: [],
        posterUrl: null,
        backdropUrl: null,
        logoUrl: null,
        imdbId: null,
        tvdbId: null,
        imdbRating: null,
        imdbRatingSource: null,
        voteAverage: null,
        isAnime: spec.isAnime,
        seasons: [],
        enriched: false,
      };
      const resolved = await openDetail(sameLoaded ? existing : placeholder, true, {
        skipPush: true,
        fromCatalog: false,
        preferredUnit: route.unit,
      });
      if (resolved && !opts?.fromPopState) {
        const canonicalKind = contentKindFromMedia(resolved.mediaType, resolved.isAnime);
        historyPort().replaceState(
          historyStateForWatch(canonicalKind, resolved.id, route.unit, false),
          buildWatchPath(canonicalKind, resolved.id, route.unit),
        );
      }
    }
  };

  const navigateHomeFromNotFound = () => {
    setView("home");
    commitHistoryPush(historyPort(), { view: "home" }, "/");
    if (!home().featured) void refreshHome();
  };

  const openAdmin = () => {
    if (!authUser()?.isAdmin) return;
    setProfileOpen(false);
    setActivePlayer(null);
    closeDetailStateOnly();
    setView("admin");
    commitHistoryPush(historyPort(), { view: "admin" }, "/admin");
  };

  const handleAuthSuccess = (user: AuthUser) => {
    const normalized: AuthUser = {
      ...user,
      role: user.role === "admin" ? "admin" : "user",
      isAdmin: user.isAdmin === true || user.role === "admin",
    };
    if (authStatus() === "unauthenticated") {
      if (splashTimer) {
        window.clearTimeout(splashTimer);
        splashTimer = undefined;
      }
      setCatalogReady(false);
      setSplashExiting(false);
      setSplashFading(false);
      setSplashLogoIntro(false);
      setSplashHidden(false);
    }
    setAuthUser(normalized);
    setAuthStatus("authenticated");
    try {
      localStorage.setItem("samflix:authed", "1");
    } catch {
      // Ignore unavailable storage.
    }
    setWatchHistory(readStorage<WatchEntry[]>(continueStorageKey(normalized.user), []));
    setMyList(readStorage<ListEntry[]>(myListStorageKey(normalized.user), []));
    const route = parseAppRoute(window.location.pathname, window.location.search);
    void refreshHome();
    if (route.view !== "home") {
      void openRouteTarget(route);
    } else if (window.location.pathname === "/index.html") {
      historyPort().replaceState({ view: "home" }, "/");
    }
  };

  const clearSessionState = () => {
    setProfileOpen(false);
    setSettingsOpen(false);
    setActivePlayer(null);
    setDetailModal(null);
    setDetail(null);
    setDetailExtras(null);
    setQuery("");
    setSearchResults([]);
    setWatchHistory([]);
    setMyList([]);
    setHome({ featured: null, heroSlides: [], continueWatching: [], myList: [], christmasMovies: [], sciFiAdventure: [], rows: [] });
    setChristmasLoading(false);
    setView("home");
    setNavStack(["home"]);
    if (splashTimer) {
      window.clearTimeout(splashTimer);
      splashTimer = undefined;
    }
    setCatalogReady(false);
    setSplashExiting(false);
    setSplashFading(false);
    setSplashLogoIntro(false);
    setSplashHidden(true);
    setAuthUser(null);
    setAuthStatus("unauthenticated");
  };

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch {
      // Clear local state regardless of network failure
    }
    clearSessionState();
  };

  const goToDownloads = () => {
    if (view() !== "mylist") {
      openMyList();
      return;
    }
    document.getElementById("m-downloads")?.scrollIntoView({
      behavior: reducedMotion() ? "auto" : "smooth",
      block: "start",
    });
  };

  // Spatial D-pad / Arrow navigation across .nav-item elements (TV-first)
  onMount(() => {
    const initialRoute = parseAppRoute(window.location.pathname, window.location.search);
    if (initialRoute.view === "home" && window.location.pathname === "/index.html") {
      historyPort().replaceState({ view: "home" }, "/");
    } else if (!window.history.state && initialRoute.view === "home") {
      historyPort().replaceState({ view: "home" }, "/");
    }

    fetch("/api/auth/me", { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) {
          setAuthUser(null);
          setAuthStatus("unauthenticated");
          return;
        }
        const payload = (await response.json().catch(() => null)) as AuthUser | null;
        if (!payload?.user) {
          setAuthUser(null);
          setAuthStatus("unauthenticated");
          return;
        }
        handleAuthSuccess({
          user: payload.user,
          name: payload.name || payload.user,
          initial: payload.initial || (payload.name || payload.user).slice(0, 1).toUpperCase(),
          role: payload.role === "admin" ? "admin" : "user",
          isAdmin: payload.isAdmin === true || payload.role === "admin",
        });
      })
      .catch(() => {
        setAuthUser(null);
        setAuthStatus("unauthenticated");
      });

    const onPopState = (e: PopStateEvent) => {
      if (authStatus() !== "authenticated") return;
      const route = parseAppRoute(window.location.pathname, window.location.search);
      const st = e.state as HistoryState | null;
      if (!closingPlayer && route.view === "detail" && activePlayer()) {
        setActivePlayer(null);
        if (detail() && detail()!.id === route.id) {
          setDetailModal(detail());
          return;
        }
      }
      if (!closingPlayer && route.view === "watch" && st?.playing && detail() && detail()!.id === route.id) {
        const kind = contentKindFromMedia(detail()!.mediaType, detail()!.isAnime);
        const unit = unitFromHistoryState(kind, st);
        if (unit.mode === "episodic" && unit.episode === selectedEpisode()?.episodeNumber && streams().length) {
          setDetailModal(detail());
          setActivePlayer(pickPreferredStream(streams(), authUser()?.user));
          return;
        }
      }
      void openRouteTarget(route, { fromPopState: true });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (tvMode()) return;
      if (settingsOpen()) {
        if (e.key === "Escape") {
          setSettingsOpen(false);
          return;
        }
      } else if (!activePlayer() && detailModal() && e.key === "Escape") {
        e.preventDefault();
        closeDetail();
        return;
      } else if (!activePlayer() && e.key === "Escape" && view() !== "home") {
        e.preventDefault();
        goBack();
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl?.tagName === "INPUT" &&
        !["checkbox", "range", "button", "submit"].includes((activeEl as HTMLInputElement).type);

      if (isTextInput) {
        // Left/Right inside search box moves cursor; Down moves out to TV grid/chips
        if (e.key !== "ArrowDown") return;
      }
      if (activeEl?.tagName === "TEXTAREA") return;
      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;

      const scopeRoot: ParentNode = settingsOpen()
        ? document.querySelector(".modal-card") || document
        : activePlayer()
          ? document.querySelector(".cinema-player") || document
          : document;

      const items = Array.from(scopeRoot.querySelectorAll<HTMLElement>(".nav-item")).filter(
        (el) => !el.hidden && el.offsetParent !== null,
      );
      if (!items.length) return;
      if (!activeEl || !items.includes(activeEl)) {
        e.preventDefault();
        items[0].focus();
        return;
      }
      e.preventDefault();
      const cur = activeEl.getBoundingClientRect();
      const cx = cur.left + cur.width / 2;
      const cy = cur.top + cur.height / 2;
      let best: HTMLElement | null = null;
      let bestScore = Infinity;
      for (const el of items) {
        if (el === activeEl) continue;
        const r = el.getBoundingClientRect();
        const dx = r.left + r.width / 2 - cx;
        const dy = r.top + r.height / 2 - cy;
        const valid =
          (e.key === "ArrowRight" && dx > 8) ||
          (e.key === "ArrowLeft" && dx < -8) ||
          (e.key === "ArrowDown" && dy > 8) ||
          (e.key === "ArrowUp" && dy < -8);
        if (!valid) continue;
        const primary = e.key === "ArrowLeft" || e.key === "ArrowRight" ? Math.abs(dx) : Math.abs(dy);
        const secondary = e.key === "ArrowLeft" || e.key === "ArrowRight" ? Math.abs(dy) : Math.abs(dx);
        const score = primary + secondary * 2.2;
        if (score < bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (best) {
        best.focus({ preventScroll: false });
        best.scrollIntoView({
          block: "nearest",
          inline: "nearest",
          behavior: reducedMotion() ? "auto" : "smooth",
        });
      }
    };

    const motionQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let rafId: number | null = null;
    let activeLenis: Lenis | null = null;

    const stopRaf = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const startRaf = () => {
      if (rafId !== null || !activeLenis) return;
      const raf = (time: number) => {
        if (!activeLenis) {
          rafId = null;
          return;
        }
        activeLenis.raf(time);
        rafId = window.requestAnimationFrame(raf);
      };
      rafId = window.requestAnimationFrame(raf);
    };

    pauseLenisRaf = stopRaf;
    resumeLenisRaf = startRaf;

    const stopLenis = () => {
      stopRaf();
      if (activeLenis) {
        activeLenis.destroy();
        activeLenis = null;
      }
      setLenisInstance(null);
    };

    const startLenis = () => {
      // TV e celular usam rolagem nativa: sem loop de rAF permanente.
      if (activeLenis || motionQuery?.matches || tvMode() || mobileMode()) return;
      const instance = new Lenis({
        autoRaf: false,
        lerp: 0.1,
        smoothWheel: true,
        respectReducedMotion: true,
        prevent: (node) =>
          node.classList.contains("modal-backdrop") ||
          node.classList.contains("cinema-player"),
      });
      activeLenis = instance;
      setLenisInstance(instance);
      if (detailModal() || settingsOpen() || activePlayer()) {
        instance.stop();
      } else {
        startRaf();
      }
    };

    createEffect(() => {
      const native = tvMode() || mobileMode();
      untrack(() => (native ? stopLenis() : startLenis()));
    });

    const onMotionChange = (event: MediaQueryListEvent) => {
      setReducedMotion(event.matches);
      if (event.matches) stopLenis();
      else startLenis();
    };
    motionQuery?.addEventListener?.("change", onMotionChange);

    const onClickOutside = (event: MouseEvent) => {
      if (!profileOpen()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".profile-wrap")) return;
      setProfileOpen(false);
    };

    // Any proxied call returning 401 (expired/invalid session) sends the user back to the login screen.
    const onUnauthorized = () => clearSessionState();
    window.addEventListener("samflix:unauthorized", onUnauthorized);

    // Botão voltar do Android (MainActivity): fecha diálogos/player/detalhe ou volta uma tela; nunca sai do app.
    const onHardwareBack = () => {
      if (settingsOpen()) {
        setSettingsOpen(false);
        return;
      }
      const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
      if (dialog) {
        dialog.close();
        return;
      }
      if (activePlayer()) {
        closePlayer();
        return;
      }
      if (detailModal()) {
        closeDetail();
        return;
      }
      if (view() !== "home") goBack();
    };
    window.addEventListener("msflix:hardware-back", onHardwareBack);

    // Deslize lateral nas abas raiz (Início, Buscar, Minha MSFLIX).
    const swipeTab = (): "home" | "search" | "mylist" | null => {
      const current = view();
      if (current === "home" || current === "catalog" || current === "news") return "home";
      if (current === "search") return "search";
      if (current === "mylist") return "mylist";
      return null;
    };
    const SWIPE_IGNORE =
      ".m-rail,.m-chips,.m-sheet,.m-detail,.m-search,input,textarea,select,.m-tabs,.m-video,.cinema-player,dialog";
    let swipeStart: { x: number; y: number; t: number; id: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      swipeStart = null;
      if (!mobileMode() || e.touches.length !== 1) return;
      if (activePlayer() || detailModal() || settingsOpen()) return;
      if (document.querySelector("dialog[open]")) return;
      if (!swipeTab()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(SWIPE_IGNORE)) return;
      const touch = e.touches[0];
      swipeStart = { x: touch.clientX, y: touch.clientY, t: performance.now(), id: touch.identifier };
    };
    const onTouchEnd = (e: TouchEvent) => {
      const start = swipeStart;
      swipeStart = null;
      if (!start) return;
      const touch = e.changedTouches[0];
      if (!touch || touch.identifier !== start.id) return;
      if (performance.now() - start.t > 700) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const order = ["home", "search", "mylist"] as const;
      const current = swipeTab();
      if (!current) return;
      const index = order.indexOf(current);
      const next = dx < 0 ? index + 1 : index - 1;
      if (next < 0 || next >= order.length) return;
      const target = order[next];
      if (target === "search") openSearch();
      else if (target === "mylist") openMyList();
      else goHome();
    };
    const onTouchCancel = () => {
      swipeStart = null;
    };
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });

    const stopDownloadWatcher = startDownloadWatcher();

    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onClickOutside);
    onCleanup(() => {
      motionQuery?.removeEventListener?.("change", onMotionChange);
      stopLenis();
      pauseLenisRaf = () => {};
      resumeLenisRaf = () => {};
      stopDownloadWatcher();
      window.removeEventListener("samflix:unauthorized", onUnauthorized);
      window.removeEventListener("msflix:hardware-back", onHardwareBack);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onClickOutside);
      window.clearTimeout(searchTimer);
    });
  });

  createEffect(() => {
    const instance = lenisInstance();
    const overlayOpen = Boolean(detailModal() || settingsOpen() || activePlayer());
    if (!instance) return;
    if (overlayOpen) {
      instance.stop();
      pauseLenisRaf();
    } else {
      instance.start();
      resumeLenisRaf();
    }
  });

  const loadNextCatalogPage = async (reset = false) => {
    const tab = navFilter();
    if (tab === "mylist") return;
    if (!reset && (infiniteLoading() || !infiniteHasMore())) return;

    const reqId = ++infiniteRequestId;
    const nextPage = reset ? 1 : infinitePage() + 1;
    if (reset) {
      setInfiniteItems([]);
      setInfinitePage(0);
      setInfiniteHasMore(true);
    }
    setInfiniteLoading(true);
    try {
      const res = await loadCatalogPage(tab, nextPage, apiKeys());
      if (reqId !== infiniteRequestId) return;
      setInfinitePage(nextPage);
      setInfiniteHasMore(res.hasMore);
      setInfiniteItems((prev) => {
        const seen = new Set(prev.map((i) => `${i.mediaType}:${i.id}`));
        const merged = [...prev];
        for (const item of res.items) {
          const k = `${item.mediaType}:${item.id}`;
          if (!seen.has(k)) {
            seen.add(k);
            merged.push(item);
          }
        }
        return merged;
      });
    } catch {
      if (reqId === infiniteRequestId) setInfiniteHasMore(false);
    } finally {
      if (reqId === infiniteRequestId) setInfiniteLoading(false);
    }
  };

  createEffect(() => {
    const tab = navFilter();
    if (authStatus() !== "authenticated" || (view() !== "home" && view() !== "catalog")) return;
    if (tab === "mylist") {
      setInfiniteItems([]);
      return;
    }
    void loadNextCatalogPage(true);
  });

  // O mobile é carregado sob demanda: o sinal refaz o observer quando o sentinela aparece.
  const [lateSentinel, setLateSentinel] = createSignal<HTMLDivElement>();

  createEffect(() => {
    if ((view() !== "home" && view() !== "catalog") || navFilter() === "mylist" || authStatus() !== "authenticated") return;
    const el = mobileMode() ? lateSentinel() : infiniteSentinelEl;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadNextCatalogPage(false);
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  const heroSlides = createMemo<UnifiedTitle[]>(() => {
    const allRows = home().rows || [];
    const f = navFilter();
    if (f === "anime") {
      const animeList = (allRows.find((r) => r.key === "anime-series")?.items || infiniteItems())
        .filter((i) => i.backdropUrl || i.posterUrl)
        .slice(0, 5);
      if (animeList.length) return animeList;
    }
    if (f === "tv") {
      const tvList = (allRows.find((r) => r.key === "trending-series")?.items || infiniteItems())
        .filter((i) => i.backdropUrl || i.posterUrl)
        .slice(0, 5);
      if (tvList.length) return tvList;
    }
    if (f === "movie") {
      const movieList = (allRows.find((r) => r.key === "trending-movies")?.items || infiniteItems())
        .filter((i) => !i.isAnime && (i.backdropUrl || i.posterUrl))
        .slice(0, 5);
      if (movieList.length) return movieList;
    }
    const slides = home().heroSlides;
    if (slides.length > 0) return slides;
    return home().featured ? [home().featured!] : [];
  });

  const featured = createMemo(() => heroSlides()[0] || home().featured);

  const showRow = (group: "continue" | "mylist" | "scifi") => {
    const f = navFilter();
    if (f === "all") return true;
    if (f === "mylist") return group === "continue" || group === "mylist";
    if (f === "movie") return group === "scifi" || group === "continue" || group === "mylist";
    return group === "continue" || group === "mylist";
  };

  const filterByNav = (items: UnifiedTitle[]) => {
    const f = navFilter();
    if (f === "tv") return items.filter((i) => i.mediaType === "tv" && !i.isAnime);
    if (f === "movie") return items.filter((i) => i.mediaType === "movie" && !i.isAnime);
    if (f === "anime") return items.filter((i) => Boolean(i.isAnime));
    return items;
  };

  // Catalog home rows: map the loaded catalog into the Stitch sections (Início + Top 10 e Coleções).
  const catalogHomeRows = createMemo<CatalogRowSection[]>(() => {
    const ROW_CARD_LIMIT = 12;
    const TOP_CARD_LIMIT = 10;
    const h = home();
    const row = (key: string) => h.rows.find((r) => r.key === key)?.items ?? [];
    const catalogLoading = homeLoading() || !catalogReady();

    const seen = new Set<string>();
    const nextItems: UnifiedTitle[] = [];
    for (const item of [
      ...h.heroSlides,
      ...(h.featured ? [h.featured] : []),
      ...row("trending-movies"),
      ...row("trending-series"),
      ...row("scifi"),
    ]) {
      if (!item || !(item.backdropUrl || item.posterUrl)) continue;
      const key = `${item.mediaType}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      nextItems.push(item);
      if (nextItems.length === ROW_CARD_LIMIT) break;
    }

    const series = row("trending-series");
    const movies = row("trending-movies").filter((item) => !item.isAnime);
    const acclaimedSeries = series
      .filter((item) => typeof item.voteAverage === "number")
      .sort((a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0))
      .slice(0, 6);
    const animeItems = [...row("anime-series"), ...row("anime-movies")];
    const recentAnime = [...animeItems]
      .sort((a, b) => Number(b.year || 0) - Number(a.year || 0))
      .slice(0, ROW_CARD_LIMIT);
    const actionAnime = animeItems
      .filter((item) => item.genres.some((genre) => /ação|action|aventura|adventure|fantasia|fantasy/i.test(genre)))
      .slice(0, ROW_CARD_LIMIT);

    return [
      {
        key: "next",
        title: "Sua próxima escolha",
        items: nextItems,
        style: "home",
        indicatorCount: 4,
        loading: catalogLoading,
        anchorId: "ch-next",
      },
      {
        key: "mylist",
        title: "Minha lista",
        items: h.myList.slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 0,
        loading: catalogLoading,
        seeAll: () => openMyList(),
        anchorId: "ch-mylist",
        emptyMessage: "Sua lista está vazia. Abra um título e toque em Minha lista para guardá-lo aqui.",
      },
      {
        key: "top-movies",
        title: "Top 10 filmes hoje no Brasil",
        items: row("trending-movies").slice(0, TOP_CARD_LIMIT),
        style: "collection",
        numbered: true,
        indicatorCount: 2,
        loading: catalogLoading,
        anchorId: "ch-top-movies",
      },
      {
        key: "protagonists",
        title: "Protagonistas que dominam a tela",
        items: (row("scifi").length > 0 ? row("scifi") : row("trending-movies")).slice(0, ROW_CARD_LIMIT),
        style: "collection",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "movies-featured",
        title: "Filmes em destaque",
        items: movies.slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "top-series",
        title: "Top 10 séries hoje no Brasil",
        items: series.slice(0, TOP_CARD_LIMIT),
        style: "collection",
        numbered: true,
        indicatorCount: 2,
        loading: catalogLoading,
        anchorId: "ch-top-series",
      },
      {
        key: "acclaimed",
        title: "Séries aclamadas pela crítica",
        items: (acclaimedSeries.length > 0 ? acclaimedSeries : series.slice(0, ROW_CARD_LIMIT)),
        style: "collection",
        indicatorCount: 2,
        loading: catalogLoading,
      },
      {
        key: "anime-series",
        title: "Animes em alta",
        items: row("anime-series").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "anime-movies",
        title: "Filmes de anime",
        items: row("anime-movies").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "anime-popular",
        title: "Animes populares",
        items: animeItems.slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "series-featured",
        title: "Séries em destaque",
        items: series.slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "anime-recent",
        title: "Animes adicionados recentemente",
        items: recentAnime,
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "anime-action",
        title: "Animes de ação e aventura",
        items: actionAnime,
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "action",
        title: "Ação",
        items: row("action").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "comedy",
        title: "Comédia",
        items: row("comedy").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "drama",
        title: "Drama",
        items: row("drama").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "anime-featured",
        title: "Animes em destaque",
        items: animeItems.slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "horror",
        title: "Terror",
        items: row("horror").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
      {
        key: "animation",
        title: "Animação",
        items: row("animation").slice(0, ROW_CARD_LIMIT),
        style: "home",
        indicatorCount: 3,
        loading: catalogLoading,
      },
    ];
  });

  const catalogRowsForView = createMemo<CatalogRowSection[]>(() => {
    const filter = view() === "catalog" ? navFilter() : "all";
    const baseRows = catalogHomeRows();
    if (filter === "all") return baseRows;

    const seriesItems = home().rows.find((item) => item.key === "trending-series")?.items ?? [];
    const seriesCategory = (key: string, title: string, pattern: RegExp): CatalogRowSection => ({
      key,
      title,
      items: seriesItems.filter((item) => item.genres.some((genre) => pattern.test(genre))).slice(0, 12),
      style: "home",
      indicatorCount: 3,
      loading: homeLoading() || !catalogReady(),
    });
    const seriesCategoryRows = [
      seriesCategory("series-action", "Séries de ação e aventura", /ação|action|aventura|adventure/i),
      seriesCategory("series-comedy", "Séries de comédia", /comédia|comedy/i),
      seriesCategory("series-drama", "Séries dramáticas", /drama/i),
      seriesCategory("series-scifi", "Séries de ficção científica", /ficção científica|science fiction|sci-fi/i),
      seriesCategory("series-crime", "Séries de suspense e crime", /crime|suspense|thriller|mistério|mystery/i),
    ];

    return [...baseRows, ...(filter === "tv" ? seriesCategoryRows : [])]
      .map((section) => ({ ...section, items: filterByNav(section.items) }))
      .filter((section) => section.items.length > 0 || Boolean(section.loading));
  });

  const newsItems = createMemo(() => {
    const seen = new Set<string>();
    return home().rows
      .flatMap((section) => section.items)
      .filter((item) => {
        const key = `${item.mediaType}:${item.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return Boolean(item.posterUrl || item.backdropUrl);
      })
      .sort((a, b) => {
        const yearDiff = Number(b.year || 0) - Number(a.year || 0);
        return yearDiff || (b.voteAverage ?? 0) - (a.voteAverage ?? 0);
      });
  });

  const newsRows = createMemo<CatalogRowSection[]>(() => {
    const recent = newsItems();
    const take = (predicate: (item: UnifiedTitle) => boolean) => recent.filter(predicate).slice(0, 12);
    return [
      { key: "news-all", title: "Lançamentos recentes", items: recent.slice(0, 18), style: "home", indicatorCount: 3 },
      { key: "news-movies", title: "Filmes mais recentes", items: take((item) => item.mediaType === "movie" && !item.isAnime), style: "home", indicatorCount: 3 },
      { key: "news-series", title: "Séries mais recentes", items: take((item) => item.mediaType === "tv" && !item.isAnime), style: "home", indicatorCount: 3 },
      { key: "news-anime", title: "Animes mais recentes", items: take((item) => Boolean(item.isAnime)), style: "home", indicatorCount: 3 },
    ];
  });

  // Catalog items used as genre card backdrops on the Categories screen.
  const categoryCatalogItems = createMemo<UnifiedTitle[]>(() => {
    const h = home();
    const seen = new Set<string>();
    const items: UnifiedTitle[] = [];
    for (const item of [...h.rows.flatMap((row) => row.items), ...h.myList, ...h.continueWatching]) {
      if (!item || !(item.backdropUrl || item.posterUrl)) continue;
      const key = `${item.mediaType}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    return items;
  });

  // O catálogo não traz um campo "original": animes e o destaque atual recebem o selo MS.
  const isOriginalTitle = (item: UnifiedTitle) => Boolean(item.isAnime) || item.id === featured()?.id;
  // "Adicionado hoje": lançamentos do ano atual ou do anterior (quando o catálogo informa o ano).
  const isAddedToday = (item: UnifiedTitle) => {
    const year = Number(item.year);
    return Number.isFinite(year) && year >= new Date().getFullYear() - 1;
  };

  const similarTo = (current: UnifiedTitle) => {
    const g = (current.genres || []).map((x) => x.toLowerCase());
    const flat = (home().rows || []).flatMap((r) => r.items || []);
    const seen = new Set<number>();
    const out: UnifiedTitle[] = [];
    for (const t of flat) {
      if (t.id === current.id || seen.has(t.id)) continue;
      const tg = (t.genres || []).map((x) => x.toLowerCase());
      if (g.length && !tg.some((x) => g.includes(x))) continue;
      seen.add(t.id);
      out.push(t);
      if (out.length >= 9) break;
    }
    return out;
  };

  const searchScreen = () => (
    <Show when={!mobileMode()} fallback={
      <MobileSearch
        query={query()}
        heading={searchHeading()}
        results={searchResults()}
        loading={searchLoading()}
        error={searchError()}
        isTop10={isTop10Title}
        onQueryChange={handleSearchInput}
        onSubmit={() => {
          window.clearTimeout(searchTimer);
          void runSearch();
        }}
        onRetry={() => void runSearch()}
        onOpenItem={(item) => void openDetail(item)}
        onPlay={(event, item) => activateTitle(event, item, true)}
        onBack={goHome}
        onMine={() => navigateCatalogNav("mylist")}
        onDownloads={goToDownloads}
      />
    }>
    <SearchPage
      query={query()}
      filter={searchFilter()}
      genre={searchGenre()}
      heading={searchHeading()}
      results={searchResults()}
      loading={searchLoading()}
      error={searchError()}
      isTop10={isTop10Title}
      renderTitle={tvMode() ? (item) => <TitleLogo item={item} token={settings().tmdbToken} class="tv-search-logo" /> : undefined}
      onQueryChange={handleSearchInput}
      onSubmit={() => {
        window.clearTimeout(searchTimer);
        void runSearch();
      }}
      onSelectShortcut={(slug) => resetSearch("all", slug)}
      onClearFilter={() => {
        window.clearTimeout(searchTimer);
        setSearchFilter("all");
        void runSearch(query(), "all", searchGenre());
      }}
      onClear={() => resetSearch("all", "")}
      onRetry={() => void runSearch()}
      onOpenItem={(item) => {
        void openDetail(item);
      }}
    />
    </Show>
  );

  /* ---- Versão TV ---- */
  createEffect(() => {
    if (!tvMode()) return;
    const stop = startTvRemote({
      onBack: () => {
        if (settingsOpen()) return void setSettingsOpen(false);
        if (activePlayer() || detailModal()) return goBack();
        if (authStatus() !== "authenticated") return;
        if (view() !== "home") return goHome();
        scrollPageTo(0);
        document.querySelector<HTMLElement>(".tv-hero__info ~ .tv-actions button, .tv-actions button")?.focus({ preventScroll: true });
      },
      onSearch: () => {
        if (authStatus() === "authenticated" && !activePlayer() && !detailModal() && !settingsOpen()) openSearch();
      },
    });
    onCleanup(stop);
  });

  const tvSection = () => {
    if (view() === "search") return "search";
    if (view() === "mylist" || view() === "history") return "mylist";
    if (view() === "admin" || view() === "notfound") return "other";
    return "browse";
  };
  const tvActiveNav = (): TvNavId | "search" | null => {
    if (tvSection() === "search") return "search";
    if (tvSection() === "mylist") return "mylist";
    if (view() !== "catalog") return "home";
    return navFilter() === "tv" ? "series" : navFilter() === "movie" ? "movies" : "anime";
  };
  const tvRows = createMemo<CatalogRowSection[]>(() => (view() === "catalog" ? catalogRowsForView() : catalogHomeRows()));
  const tvPicks = () => (tvRows().find((row) => row.key === "next") ?? tvRows()[0])?.items ?? [];
  const tvHeroItems = () => {
    if (view() === "catalog") return tvPicks();
    return home().heroSlides.length ? home().heroSlides : home().featured ? [home().featured!] : [];
  };
  const tvOriginals = createMemo<TvRow>(() => {
    const seen = new Set<string>();
    const hero = tvHeroItems()[0];
    const items = tvRows()
      .flatMap((row) => row.items)
      .filter((item) => {
        const key = `${item.mediaType}:${item.id}`;
        if (seen.has(key) || !isOriginalTitle(item) || (hero && sameTitle(hero, item))) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 12);
    if (items.length >= 3) return { key: "originals", title: "Só na MSFLIX", items };
    return { key: "originals", title: "Em alta agora", items: tvPicks().slice(1, 13) };
  });
  const tvShelves = createMemo<TvRow[]>(() =>
    tvRows()
      .filter((row) => row.key !== "next" && row.key !== "mylist" && row.items.length > 0)
      .map((row, index) => ({ key: row.key, title: index === 0 ? "Escolhas de hoje para você" : row.title, items: row.items })),
  );
  const tvMyRows = createMemo<TvRow[]>(() => [
    {
      key: "continue",
      title: "Continuar assistindo",
      items: watchHistory()
        .filter((entry) => !isCompletedMovie(entry))
        .map((entry) => hydrateLocalEntry(entry, entry.progress, entry.episodeLabel)),
    },
    { key: "mylist", title: "Minha lista", items: myList().map((entry) => hydrateLocalEntry(entry)) },
    { key: "watched", title: "Já assistidos", items: completedHistory().map((entry) => hydrateLocalEntry(entry)) },
  ]);
  const tvRankLabel = (item: UnifiedTitle) => {
    const rowKey = item.mediaType === "tv" ? "trending-series" : "trending-movies";
    const index = (home().rows.find((row) => row.key === rowKey)?.items ?? []).slice(0, 10).findIndex((entry) => sameTitle(entry, item));
    return index < 0 ? null : `#${index + 1} em ${item.mediaType === "tv" ? "Séries" : "Filmes"}`;
  };
  const navigateTv = (id: TvNavId) => {
    if (id === "home") goHome();
    else navigateCatalogNav(id);
    window.scrollTo(0, 0);
  };

  const categoryOptions = [
    { key: "all", label: "Todas as categorias" },
    { key: "trending-movies", label: "Filmes em alta" },
    { key: "trending-series", label: "Séries em alta" },
    { key: "anime-series", label: "Animes em alta" },
    { key: "anime-movies", label: "Filmes de anime" },
    { key: "action", label: "Ação" },
    { key: "comedy", label: "Comédia" },
    { key: "drama", label: "Drama" },
    { key: "scifi", label: "Ficção Científica" },
    { key: "horror", label: "Terror" },
    { key: "animation", label: "Animação" },
  ];

  const visibleRows = createMemo(() => {
    const rows = home().rows || [];
    const nav = navFilter();
    const cat = categoryFilter();
    const byNav = rows.filter((r) => {
      if (nav === "mylist") return false;
      if (nav === "tv") return r.key === "trending-series";
      if (nav === "movie") return !["trending-series", "anime-series", "anime-movies"].includes(r.key);
      if (nav === "anime") return r.key === "anime-series" || r.key === "anime-movies";
      return true;
    });
    if (cat === "all") return byNav;
    return byNav.filter((r) => r.key === cat);
  });

  const infiniteSectionTitle = createMemo(() => {
    const f = navFilter();
    if (f === "tv") return "Catálogo completo de Séries";
    if (f === "movie") return "Catálogo completo de Filmes";
    if (f === "anime") return "Catálogo completo de Animes";
    return "Explorar catálogo completo";
  });

  // Fade splash out smoothly when initial auth check resolves to unauthenticated.
  createEffect(() => {
    if (authStatus() !== "unauthenticated" || splashHidden() || splashFading()) return;
    setSplashFading(true);
    splashTimer = window.setTimeout(() => {
      setSplashHidden(true);
      setSplashFading(false);
      splashTimer = undefined;
    }, 300);
  });

  // Safety: never block the UI for more than 3 seconds.
  createEffect(() => {
    if (authStatus() !== "authenticated" || catalogReady()) return;
    const timer = window.setTimeout(() => {
      if (!catalogReady()) setCatalogReady(true);
    }, 3000);
    onCleanup(() => window.clearTimeout(timer));
  });

  // Reveal the motion logo only after the first usable catalog view exists.
  createEffect(() => {
    if (!catalogReady() || splashLogoIntro() || splashHidden() || typeof window === "undefined") return;
    setSplashLogoIntro(true);
    splashTimer = window.setTimeout(() => {
      setSplashExiting(true);
      splashTimer = window.setTimeout(() => {
        setSplashHidden(true);
        splashTimer = undefined;
      }, reducedMotion() ? 0 : 850);
    }, reducedMotion() ? 0 : 3100);
  });

  const profileMenu = () => (
    <div class="profile-menu" role="dialog" aria-label="Preferências rápidas">
      <div class="profile-menu__head">
        <div class="profile-menu__account">
          <span class="profile-menu__title">{authUser()?.name || "Conta"}</span>
          <Show when={authUser()?.user}>
            <span class="profile-menu__handle">@{authUser()?.user}</span>
          </Show>
        </div>
        <span class="mono-badge">4K HDR</span>
      </div>
      <label class="profile-menu__row">
        <span>Reprodução automática</span>
        <input type="checkbox" checked={autoplay()} onChange={(e) => setAutoplay(e.currentTarget.checked)} />
      </label>
      <label class="profile-menu__row">
        <span>Legendas em PT-BR</span>
        <input type="checkbox" checked={subtitlesPt()} onChange={(e) => setSubtitlesPt(e.currentTarget.checked)} />
      </label>
      <label class="profile-menu__row">
        <span>Modo TV</span>
        <input
          type="checkbox"
          checked={tvMode()}
          onChange={(e) => {
            setProfileOpen(false);
            setTvMode(e.currentTarget.checked);
          }}
        />
      </label>
      <Show when={authUser()?.isAdmin}>
        <button type="button" class="profile-menu__action focusable" onClick={openAdmin}>
          <SettingsIcon size={16} />
          <span>Painel Admin</span>
        </button>
      </Show>
      <button type="button" class="profile-menu__action focusable" onClick={openHistory}>
        <HistoryIcon size={16} />
        <span>Histórico de reprodução</span>
      </button>
      <button
        type="button"
        class="profile-menu__action focusable"
        onClick={() => {
          setProfileOpen(false);
          setSettingsOpen(true);
        }}
      >
        <SettingsIcon size={16} />
        <span>Conta e cache</span>
      </button>
      <button
        type="button"
        class="profile-menu__action profile-menu__action--danger focusable"
        onClick={handleLogout}
      >
        <LogoutIcon size={16} />
        <span>Sair da conta</span>
      </button>
    </div>
  );

  return (
    <>
    <Show
      when={authStatus() === "authenticated"}
      fallback={
        <Show when={authStatus() === "unauthenticated"}>
          <Show when={mobileMode()} fallback={<LoginScreen onSuccess={handleAuthSuccess} />}>
            <MobileLogin onSuccess={handleAuthSuccess} />
          </Show>
        </Show>
      }
    >
    <div class="app-shell" classList={{ "is-tv": tvMode() }}>
      <WatchLoader />
      {/* =======================
          VIEW -1: 404 NOT FOUND
          ======================= */}
      <Show when={view() === "notfound"}>
        <NotFoundPage
          onGoHome={navigateHomeFromNotFound}
          onGoBack={() => {
            if (window.history.length > 1) window.history.back();
            else navigateHomeFromNotFound();
          }}
        />
      </Show>

      {/* =======================
          VIEW 0: ADMIN DASHBOARD
          ======================= */}
      <Show when={view() === "admin" && authUser()?.isAdmin}>
        <Suspense fallback={lazyFallback}>
        <AdminDashboard
          currentUser={authUser()!}
          onBack={goHome}
          onUnauthorized={() => clearSessionState()}
        />
        </Suspense>
      </Show>

      {/* =======================
          VIEW 1: HOME CATALOG
          ======================= */}
      <Show when={mobileMode() && (view() === "home" || view() === "catalog" || view() === "news")}>
        <MobileHome
          title={view() === "news" ? "Novidades" : view() === "catalog" ? (navFilter() === "tv" ? "Séries" : navFilter() === "movie" ? "Filmes" : "Animes") : "Início"}
          active={view() === "news" ? "news" : view() === "catalog" ? (navFilter() === "tv" ? "series" : navFilter() === "movie" ? "movies" : "anime") : "home"}
          hero={(view() === "news" ? newsItems()[0] : featured()) ?? null}
          rank={(() => { const item = view() === "news" ? newsItems()[0] : featured(); return item ? tvRankLabel(item) : null; })()}
          inList={isInMyList((view() === "news" ? newsItems()[0] : featured()) ?? null)}
          rows={view() === "news" ? newsRows() : catalogRowsForView()}
          grid={view() === "news" ? [] : infiniteItems()}
          sentinel={setLateSentinel}
          token={settings().tmdbToken}
          loading={homeLoading() || !catalogReady()}
          error={homeError()}
          isTop10={isTop10Title}
          onRetry={() => void refreshHome()}
          onPlay={(event, item) => activateTitle(event, item, true)}
          onToggleList={toggleMyList}
          onOpenItem={(item) => void openDetail(item)}
          onNavigate={navigateCatalogNav}
          onSearch={openSearch}
          onDownloads={goToDownloads}
        />
      </Show>

      <Show when={!tvMode() && !mobileMode() && (view() === "home" || view() === "catalog" || view() === "news")}>
        <CatalogHomePage
          activeNav={() => view() === "news" ? "news" : view() === "catalog" ? (navFilter() === "tv" ? "series" : navFilter() === "movie" ? "movies" : "anime") : "home"}
          tmdbToken={settings().tmdbToken}
          hero={featured()}
          heroSlides={view() === "news" ? newsItems().slice(0, 5) : heroSlides()}
          loading={homeLoading() || !catalogReady()}
          heroError={homeError()}
          hasTmdb={hasTmdb()}
          onRetry={() => void refreshHome()}
          rows={view() === "news" ? newsRows() : catalogRowsForView()}
          infiniteItems={view() === "news" ? [] : infiniteItems()}
          infiniteLoading={view() === "news" ? false : infiniteLoading()}
          infiniteHasMore={view() === "news" ? false : infiniteHasMore()}
          infiniteSentinelRef={(el) => {
            infiniteSentinelEl = el;
          }}
          infiniteTitle={view() === "news" ? "Mais títulos recentes" : infiniteSectionTitle()}
          showInfinite={view() !== "news"}
          profileOpen={profileOpen()}
          onToggleProfile={() => setProfileOpen(!profileOpen())}
          profileMenu={profileMenu}
          onNavigate={navigateCatalogNav}
          isOriginal={isOriginalTitle}
          isAddedToday={isAddedToday}
          onWatch={(event, item) => activateTitle(event, item, true)}
          onOpenInfo={(event, item) => activateTitle(event, item)}
          onOpenItem={(item) => {
            void openDetail(item);
          }}
          onOpenSearch={openSearch}
        />
      </Show>

      {/* =======================
          VIEW 1B: SUB-PAGES (Minha lista, Categorias, Histórico)
          ======================= */}
      <Show when={mobileMode() && view() === "mylist"}>
        <MobileMine
          name={authUser()?.name || "Conta"}
          userKey={authUser()?.user || ""}
          isAdmin={Boolean(authUser()?.isAdmin)}
          continuing={tvMyRows()[0].items}
          list={tvMyRows()[1].items}
          isInList={isInMyList}
          onToggleList={toggleMyList}
          onRemove={(item) => {
            const entry = watchHistory().find((e) => sameTitle(e, item));
            if (entry) removeHistoryEntry(entry);
          }}
          onPlay={(event, item) => activateTitle(event, item, true)}
          onOpenItem={(item) => void openDetail(item)}
          onHome={goHome}
          onSearch={openSearch}
          onNews={openNews}
          onAccount={() => setSettingsOpen(true)}
          onHistory={openHistory}
          onAdmin={openAdmin}
          onDownloads={goToDownloads}
          onLogout={() => void handleLogout()}
        />
      </Show>

      <Show when={mobileMode() && view() === "history"}>
        <MobileHistory
          entries={watchHistory()}
          onOpen={(entry) => {
            const item = hydrateLocalEntry(entry, entry.progress, entry.episodeLabel);
            void openDetail(item, true);
          }}
          onRemove={removeHistoryEntry}
          onClear={clearWatchHistory}
          onBack={goBack}
          onHome={goHome}
          onSearch={openSearch}
          onMine={openMyList}
          onDownloads={goToDownloads}
        />
      </Show>

      <Show when={mobileMode() && view() === "categories"}>
        <MobileCategories
          items={categoryCatalogItems()}
          onSelectCategory={openGenreSearch}
          onBack={goBack}
          onHome={goHome}
          onSearch={openSearch}
          onMine={openMyList}
          onDownloads={goToDownloads}
        />
      </Show>

      <Show when={!tvMode() && !mobileMode() && (view() === "mylist" || view() === "categories" || view() === "history")}>
        <CatalogNavbar
          solid
          active={() => (view() === "mylist" ? "mylist" : view() === "categories" ? "categories" : null)}
          profileOpen={profileOpen()}
          profileMenu={profileMenu}
          onNavigate={navigateCatalogNav}
          onOpenSearch={openSearch}
          onToggleProfile={() => setProfileOpen(!profileOpen())}
        />
        <Show when={view() === "mylist"}>
          <MyListPage
            items={home().myList}
            tmdbToken={settings().tmdbToken}
            loading={homeLoading() || !catalogReady()}
            isOriginal={isOriginalTitle}
            onOpenItem={(item) => {
              void openDetail(item);
            }}
            onExplore={goHome}
            onTop10={() => goHomeToSection("ch-top-movies")}
          />
        </Show>
        <Show when={view() === "categories"}>
          <CategoriesPage items={categoryCatalogItems()} onSelectCategory={openGenreSearch} />
        </Show>
        <Show when={view() === "history"}>
          <HistoryPage
            entries={watchHistory()}
            onOpen={(entry) => {
              const item = hydrateLocalEntry(entry, entry.progress, entry.episodeLabel);
              void openDetail(item, true);
            }}
            onRemove={removeHistoryEntry}
            onClear={clearWatchHistory}
          />
        </Show>
      </Show>

      {/* =======================
          VIEW 2: SEARCH PAGE
          ======================= */}
      <Show when={!tvMode() && view() === "search"}>
        <Show when={!mobileMode()}>
        <CatalogNavbar
          solid
          active={() => null}
          profileOpen={profileOpen()}
          profileMenu={profileMenu}
          onNavigate={navigateCatalogNav}
          onOpenSearch={openSearch}
          onToggleProfile={() => setProfileOpen(!profileOpen())}
        />
        </Show>
        {searchScreen()}
      </Show>

      {/* =======================
          VIEW 3: DETAIL PAGE
          ======================= */}
      <Show when={!tvMode() && detailModal() && detail()}>
        {(item) => {
          const extras = () => detailExtras();
          const cert = () => extras()?.certification || "L";
          const topRank = () => {
            const current = item();
            const rowKey = current.mediaType === "tv" ? "trending-series" : "trending-movies";
            const items = home().rows.find((r) => r.key === rowKey)?.items ?? [];
            const idx = items
              .slice(0, 10)
              .findIndex((entry) => entry.id === current.id && entry.mediaType === current.mediaType);
            return idx >= 0 ? idx + 1 : null;
          };
          const similarTitles = () => similarTo(item());
          return (
            <Show when={!mobileMode()} fallback={
              <MobileDetail
                item={item()}
                extras={detailExtras()}
                topRank={topRank()}
                inList={isInMyList(item())}
                liked={likedTitle()}
                muted={modalMuted()}
                videoReady={videoReady()}
                setVideoEl={(el) => {
                  modalVideoEl = el;
                }}
                onVideoReady={() => setVideoReady(true)}
                onVideoError={() => setVideoReady(false)}
                onClose={closeDetail}
                onWatch={() => void handleWatch(item())}
                onDownload={() => downloadMovie(item())}
                onToggleList={() => toggleMyList(item())}
                onToggleLike={() => setLikedTitle(!likedTitle())}
                onToggleMute={toggleModalMute}
                streamsLoading={streamsLoading()}
                streamMessage={streamMessage()}
                streams={streams()}
                onOpenStream={(stream) => {
                  savePreferredSource(authUser()?.user, stream);
                  openPlayer(stream);
                }}
                selectedSeason={selectedSeason()}
                episodes={seasonEpisodes()}
                episodesLoading={episodesLoading()}
                onSelectSeason={(season) => {
                  setDetailEpisodePicked(true);
                  void loadSeason(item(), season);
                }}
                onSelectEpisode={(ep) => {
                  setDetailEpisodePicked(true);
                  setSelectedEpisode(ep);
                  void handleWatch(item(), { mode: "episodic", season: selectedSeason(), episode: ep.episodeNumber });
                }}
                similar={similarTitles()}
                onOpenSimilar={(similar) => void openDetail(similar)}
              />
            }>
            <DetailModal
              item={item()}
              extras={detailExtras()}
              loading={detailLoading()}
              topRank={topRank()}
              inMyList={isInMyList(item())}
              liked={likedTitle()}
              modalMuted={modalMuted()}
              videoReady={videoReady()}
              modalIdle={modalIdle()}
              streamsLoading={streamsLoading()}
              streamMessage={streamMessage()}
              streams={streams()}
              selectedSeason={selectedSeason()}
              seasonEpisodes={seasonEpisodes()}
              episodesLoading={episodesLoading()}
              selectedEpisode={selectedEpisode()}
              similarTitles={similarTitles()}
              recommendationsHighlight={recommendationsHighlight()}
              isInMyList={isInMyList}
              setModalBackdropEl={(el) => {
                modalBackdropEl = el;
              }}
              setModalVideoEl={(el) => {
                modalVideoEl = el;
              }}
              onModalScroll={handleModalScroll}
              onResetIdle={resetModalIdle}
              onVideoLoadedData={() => {
                setVideoReady(true);
                resetModalIdle();
              }}
              onVideoCanPlay={() => setVideoReady(true)}
              onVideoError={() => setVideoReady(false)}
              onClose={closeDetail}
              onWatch={() => void handleWatch(item())}
              onDownload={() => downloadMovie(item())}
              onToggleList={() => toggleMyList(item())}
              onToggleLike={() => setLikedTitle(!likedTitle())}
              onToggleMute={toggleModalMute}
              onOpenSettings={() => setSettingsOpen(true)}
              onOpenStream={(stream) => {
                  savePreferredSource(authUser()?.user, stream);
                  openPlayer(stream);
                }}
              onSelectSeason={(seasonNumber) => {
                setDetailEpisodePicked(true);
                void loadSeason(item(), seasonNumber);
              }}
              onSelectEpisode={(ep) => {
                setDetailEpisodePicked(true);
                setSelectedEpisode(ep);
                void handleWatch(item(), {
                  mode: "episodic",
                  season: selectedSeason(),
                  episode: ep.episodeNumber,
                });
              }}
              onOpenSimilar={(similar) => void openDetail(similar)}
              onToggleSimilarList={(similar) => toggleMyList(similar)}
            />
            </Show>
          );
        }}
      </Show>

      {/* =======================
          VERSÃO TV
          ======================= */}
      <Show when={tvMode() && tvSection() !== "other"}>
        <TvNavbar
          active={tvActiveNav()}
          initial={authUser()?.initial || "M"}
          onNavigate={navigateTv}
          onSearch={openSearch}
          onSettings={() => setSettingsOpen(true)}
        />
        <Show when={tvSection() === "search"}>{searchScreen()}</Show>
        <Show when={tvSection() === "mylist"}>
          <TvMyMsflix rows={tvMyRows()} token={settings().tmdbToken} isOriginal={isOriginalTitle} onOpen={(item) => void openDetail(item)} />
        </Show>
        <Show when={tvSection() === "browse" && tvActiveNav()} keyed>
          {(_section) => (
            <Suspense fallback={lazyFallback}>
            <TvBrowse
              heroItems={tvHeroItems()}
              originals={tvOriginals()}
              picks={tvPicks()}
              rows={tvShelves()}
              token={settings().tmdbToken}
              keys={apiKeys()}
              isOriginal={isOriginalTitle}
              rankLabel={tvRankLabel}
              onWatch={(item) => void openDetail(item, true)}
              onOpen={(item) => void openDetail(item)}
            />
            </Suspense>
          )}
        </Show>
      </Show>
      <Show when={tvMode() && detailModal() && detail()}>
        <Suspense fallback={lazyFallback}>
        <TvDetail
          item={detail()!}
          extras={detailExtras()}
          token={settings().tmdbToken}
          navbar={
            <TvNavbar
              active={tvActiveNav()}
              initial={authUser()?.initial || "M"}
              onNavigate={(id) => {
                closeDetailStateOnly();
                navigateTv(id);
              }}
              onSearch={openSearch}
              onSettings={() => setSettingsOpen(true)}
            />
          }
          watched={watchHistory().find((entry) => sameTitle(entry, detail()!))}
          inMyList={isInMyList(detail()!)}
          streamsLoading={streamsLoading()}
          streamMessage={streamMessage()}
          selectedSeason={selectedSeason()}
          selectedEpisode={selectedEpisode()}
          episodes={seasonEpisodes()}
          episodesLoading={episodesLoading()}
          similar={similarTo(detail()!)}
          isOriginal={isOriginalTitle}
          onWatch={() => void handleWatch(detail()!)}
          onToggleList={() => toggleMyList(detail()!)}
          onSelectSeason={(season) => {
            setDetailEpisodePicked(true);
            void loadSeason(detail()!, season);
          }}
          onPlayEpisode={(episode, resume) => {
            // Só o episódio salvo no histórico continua de onde parou.
            setDetailEpisodePicked(!resume);
            setSelectedEpisode(episode);
            void handleWatch(detail()!, { mode: "episodic", season: selectedSeason(), episode: episode.episodeNumber });
          }}
          onOpenSimilar={(item) => void openDetail(item)}
        />
        </Suspense>
      </Show>

      {/* Player Modal */}
      <Show when={activePlayer() && detail()}>
        <Suspense fallback={lazyFallback}>
        <Player
          settings={settings()}
          user={authUser()?.user || ""}
          stream={currentPlayerStream()!}
          streams={streams()}
          isAnime={currentPlayerItem()!.isAnime}
          title={currentPlayerItem()!.title}
          description={currentPlayerItem()!.overview}
          subtitle={
            currentPlayerItem()!.mediaType === "tv" && selectedEpisode()
              ? `T${selectedSeason()}:E${selectedEpisode()!.episodeNumber} · ${selectedEpisode()!.name}`
              : currentPlayerItem()!.yearLabel || currentPlayerStream()!.quality || "Original"
          }
          posterUrl={selectedEpisode()?.thumbnailUrl || currentPlayerItem()!.backdropUrl || currentPlayerItem()!.posterUrl}
          episodes={currentPlayerItem()!.mediaType === "tv" ? seasonEpisodes() : []}
          seasons={currentPlayerItem()!.seasons}
          loadEpisodes={(season) => getSeasonEpisodes(currentPlayerItem()!, season, apiKeys())}
          currentEpisodeNumber={selectedEpisode()?.episodeNumber ?? (currentPlayerItem()!.mediaType === "tv" ? 1 : undefined)}
          seasonNumber={selectedSeason()}
          malId={currentPlayerItem()!.isAnime ? animeMalId() : null}
          cacheContext={{
            mediaType: currentPlayerItem()!.isAnime ? "anime" : currentPlayerItem()!.mediaType === "movie" ? "movie" : "series",
            id: currentPlayerItem()!.id,
            season: currentPlayerItem()!.mediaType === "tv" ? selectedSeason() : undefined,
            episode: currentPlayerItem()!.mediaType === "tv" ? selectedEpisode()?.episodeNumber ?? 1 : undefined,
          }}
          startMode={playbackStartMode()}
          resumePositionSeconds={resumePositionHint()}
          switchingEpisode={episodeSwitching()}
          onSelectStream={(nextStream) => {
            savePreferredSource(authUser()?.user, nextStream);
            setActivePlayer(nextStream);
          }}
          onAutoFallbackStream={(nextStream) => setActivePlayer(nextStream)}
          onSelectEpisode={playEpisodeFromPlayer}
          onExitSave={(info) => {
            const episode = selectedEpisode();
            const item = currentPlayerItem();
            if (!item) return;
            setDetailEpisodePicked(false);
            const epLabel = item.mediaType === "tv" && episode
              ? `T${info.season || selectedSeason()}:E${info.episode || episode.episodeNumber}`
              : undefined;
            recordWatch(item, {
              episodeLabel: epLabel,
              progress: info.progress,
              positionSeconds: info.positionSeconds,
              durationSeconds: info.durationSeconds,
              season: item.mediaType === "tv" ? (info.season || selectedSeason()) : undefined,
              episode: item.mediaType === "tv" ? (info.episode || episode?.episodeNumber) : undefined,
              stream: info.stream,
            });
          }}
          onFilmFinished={focusRecommendations}
          onClose={closePlayer}
          onGoHome={goHome}
        />
        </Suspense>
      </Show>

      {/* Settings Modal */}
      <Show when={settingsOpen()}>
        <SettingsModal
          user={authUser()}
          onLogout={handleLogout}
          onClose={() => setSettingsOpen(false)}
          onExitTv={
            tvMode()
              ? () => {
                  setSettingsOpen(false);
                  setTvMode(false);
                }
              : undefined
          }
        />
      </Show>
    </div>
    </Show>

    <Show when={!splashHidden()}>
      <div
        class={`boot-splash ${splashExiting() ? "is-exiting" : ""} ${splashFading() ? "is-fading" : ""}`}
        role="status"
        aria-label="Carregando catálogo"
      >
        <div class="boot-splash__bg" />
        <Show when={!splashLogoIntro()}>
          <MSLoader kind="ring" variant="icon" speed={1} delay={250} label="Carregando catálogo" />
        </Show>
        <Show when={splashLogoIntro()}>
          <div class="boot-splash__logo" classList={{ "is-zooming": splashExiting() }}>
            <MSLogo
              variant="logo"
              intro="trace"
              idle={[]}
              speed={0.75}
              width="min(80vw, 520px)"
              label="MSFLIX"
            />
          </div>
        </Show>
      </div>
    </Show>
    </>
  );
}

function SettingsModal(props: { user: AuthUser | null; onLogout: () => void; onClose: () => void; onExitTv?: () => void }) {
  const [cacheCount, setCacheCount] = createSignal(getCacheStats().entries);
  const [notice, setNotice] = createSignal("");

  return (
    <div class="modal-backdrop" data-lenis-prevent onClick={props.onClose}>
      <div class="modal-card" ref={(el) => trapDialogFocus(el, !tvMode())} role="dialog" aria-modal="true" aria-label="Conta e configurações" onClick={(e) => e.stopPropagation()}>
        <div class="modal-head">
          <h2>Conta e cache</h2>
          <button type="button" class="icon-btn nav-item focusable" aria-label="Fechar" onClick={props.onClose}>
            <CloseIcon size={20} />
          </button>
        </div>

        <Show when={props.user}>
          {(u) => (
            <div class="settings-account">
              <span class="settings-account__avatar" aria-hidden="true">
                {u().initial}
              </span>
              <div class="settings-account__info">
                <strong>{u().name}</strong>
                <span>@{u().user}</span>
              </div>
            </div>
          )}
        </Show>

        <p class="modal-note">
          Sessão gerenciada por cookie HttpOnly no worker. Cache local ativo ({cacheCount()} itens).
        </p>

        <Show when={notice()}>
          <p class="modal-note modal-note--bright">{notice()}</p>
        </Show>

        <div class="settings-actions">
          <button
            type="button"
            class="btn btn--secondary btn--sm nav-item focusable"
            onClick={() => {
              const removed = clearCatalogCache();
              setCacheCount(0);
              setNotice(`Cache limpo (${removed} entradas removidas).`);
            }}
          >
            Limpar cache
          </button>
          <Show when={props.onExitTv}>
            <button type="button" class="btn btn--secondary btn--sm nav-item focusable" onClick={() => props.onExitTv?.()}>
              Desativar modo TV
            </button>
          </Show>
          <button
            type="button"
            class="btn btn--red nav-item focusable"
            onClick={props.onLogout}
          >
            <LogoutIcon size={16} />
            <span>Sair da conta</span>
          </button>
        </div>
      </div>
    </div>
  );
}
