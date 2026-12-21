import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { api, bytes, type Episode as ApiEpisode, type Season as ApiSeason, type Settings, type Stream } from "./api";
import {
  clearCatalogCache,
  fetchFanartLogo,
  getCacheStats,
  getSeasonEpisodes,
  loadHomeCatalog,
  preloadImage,
  resolveCatalogTitle,
  searchCatalog,
  type ApiKeys,
  type HomeCatalog,
  type ListEntry,
  type SearchFilter,
  type UnifiedEpisode,
  type UnifiedTitle,
  type WatchEntry,
} from "./catalog";
import {
  ArrowBackIcon,
  CalendarIcon,
  CheckIcon,
  ChevronLeftIcon,
  ClockIcon,
  CloseIcon,
  DropDownIcon,
  FilmIcon,
  InfoIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  StarIcon,
  TvIcon,
} from "./icons";
import { Player } from "./player";

type View = "home" | "search" | "detail";
type NavFilter = "all" | "tv" | "movie" | "mylist";
type HistoryState = { view: View; playing?: boolean; id?: number; mediaType?: "movie" | "tv" };

const SETTINGS_KEY = "samflix:settings";
const SETTINGS_VERSION_KEY = "samflix:settings-version";
const SETTINGS_VERSION = import.meta.env.VITE_API_BASE || "https://api.ascenda.digital";
const WATCH_KEY = "samflix:continue";
const LIST_KEY = "samflix:mylist";

const DEFAULT_SETTINGS: Settings = {
  apiBase: import.meta.env.VITE_API_BASE || "https://api.ascenda.digital",
  apiKey: import.meta.env.VITE_API_KEY || "",
  tmdbToken: import.meta.env.VITE_TMDB_TOKEN || "",
  fanartKey: import.meta.env.VITE_FANART_KEY || "",
  omdbKey: import.meta.env.VITE_OMDB_KEY || "",
  tvmazeKey: import.meta.env.VITE_TVMAZE_KEY || "",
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
  if (localStorage.getItem(SETTINGS_VERSION_KEY) !== SETTINGS_VERSION) {
    localStorage.setItem(SETTINGS_VERSION_KEY, SETTINGS_VERSION);
  }
  const saved = readStorage<Partial<Settings>>(SETTINGS_KEY, {});
  const merged: Settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const value = saved[key];
    if (typeof value === "string" && value.trim()) merged[key] = value.trim();
  }
  return merged;
}

const sameTitle = (a: { id: number; mediaType: string }, b: { id: number; mediaType: string }) =>
  a.id === b.id && a.mediaType === b.mediaType;

export function App() {
  const [settings, setSettings] = createSignal<Settings>(loadSettings());
  const [view, setView] = createSignal<View>("home");
  const [navStack, setNavStack] = createSignal<View[]>(["home"]);
  const [navFilter, setNavFilter] = createSignal<NavFilter>("all");
  const [profileOpen, setProfileOpen] = createSignal(false);
  const [scrolled, setScrolled] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [autoplay, setAutoplay] = createSignal(true);
  const [subtitlesPt, setSubtitlesPt] = createSignal(true);

  const [watchHistory, setWatchHistory] = createSignal<WatchEntry[]>(readStorage(WATCH_KEY, []));
  const [myList, setMyList] = createSignal<ListEntry[]>(readStorage(LIST_KEY, []));

  // Home state
  const [home, setHome] = createSignal<HomeCatalog>({
    featured: null,
    continueWatching: [],
    myList: [],
    sciFiAdventure: [],
    rows: [],
  });
  const [categoryFilter, setCategoryFilter] = createSignal<string>("all");
  const [categoryMenuOpen, setCategoryMenuOpen] = createSignal(false);
  const [homeLogos, setHomeLogos] = createSignal<Record<string, string>>({});
  const [homeLoading, setHomeLoading] = createSignal(false);
  const [homeError, setHomeError] = createSignal("");

  // Search state
  const [query, setQuery] = createSignal("");
  const [searchFilter, setSearchFilter] = createSignal<SearchFilter>("all");
  const [searchResults, setSearchResults] = createSignal<UnifiedTitle[]>([]);
  const [searchLoading, setSearchLoading] = createSignal(false);
  const [searchError, setSearchError] = createSignal("");

  // Detail state
  const [detail, setDetail] = createSignal<UnifiedTitle | null>(null);
  const [detailModal, setDetailModal] = createSignal<UnifiedTitle | null>(null);
  const [detailLoading, setDetailLoading] = createSignal(false);
  const [selectedSeason, setSelectedSeason] = createSignal<number>(1);
  const [seasonEpisodes, setSeasonEpisodes] = createSignal<UnifiedEpisode[]>([]);
  const [episodesLoading, setEpisodesLoading] = createSignal(false);
  const [selectedEpisode, setSelectedEpisode] = createSignal<UnifiedEpisode | null>(null);

  // Playback / Fenix Rust API state
  const [streams, setStreams] = createSignal<Stream[]>([]);
  const [streamsLoading, setStreamsLoading] = createSignal(false);
  const [streamMessage, setStreamMessage] = createSignal("");
  const [activePlayer, setActivePlayer] = createSignal<Stream | null>(null);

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
            at: Date.now(),
          },
          ...myList(),
        ].slice(0, 48);
    setMyList(next);
    localStorage.setItem(LIST_KEY, JSON.stringify(next));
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
        seasons: [],
        enriched: false,
      })),
    }));
  };

  const recordWatch = (item: UnifiedTitle, episodeLabel?: string, progress = 0.4) => {
    const row: WatchEntry = {
      id: item.id,
      mediaType: item.mediaType,
      title: item.title,
      posterUrl: item.posterUrl,
      backdropUrl: item.backdropUrl,
      logoUrl: item.logoUrl,
      year: item.year,
      progress,
      episodeLabel,
      at: Date.now(),
    };
    const next = [row, ...watchHistory().filter((e) => !sameTitle(e, row))].slice(0, 12);
    setWatchHistory(next);
    localStorage.setItem(WATCH_KEY, JSON.stringify(next));
  };

  const refreshHome = async () => {
    if (!hasTmdb()) {
      setHomeError("Configure seu token de leitura TMDB para carregar o catálogo.");
      return;
    }
    setHomeLoading(true);
    setHomeError("");
    try {
      const data = await loadHomeCatalog(apiKeys(), watchHistory(), myList());
      setHome(data);
      // Lazy-enrich Fanart.tv transparent logos for featured movie cards (cached 7d)
      const featuredCards = data.sciFiAdventure.slice(0, 6);
      Promise.allSettled(
        featuredCards.map(async (card) => {
          const logo = await fetchFanartLogo("movie", card.id, null, apiKeys().fanartKey);
          if (logo) {
            setHomeLogos((prev) => ({ ...prev, [`movie:${card.id}`]: logo }));
          }
        }),
      );
    } catch (error) {
      setHomeError(error instanceof Error ? error.message : "Falha ao carregar catálogo.");
    } finally {
      setHomeLoading(false);
    }
  };

  const runSearch = async (text = query(), filter = searchFilter()) => {
    if (!hasTmdb()) {
      setSearchError("Configure seu token TMDB nas Configurações para pesquisar.");
      setSearchResults([]);
      return;
    }
    setSearchLoading(true);
    setSearchError("");
    try {
      const items = await searchCatalog(text, filter, apiKeys());
      setSearchResults(items);
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : "Pesquisa falhou.");
    } finally {
      setSearchLoading(false);
    }
  };

  let searchTimer: number | undefined;
  const handleSearchInput = (value: string) => {
    setQuery(value);
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      runSearch(value, searchFilter());
    }, 280);
  };

  const pushRoute = (nextView: View, extra?: { playing?: boolean; item?: UnifiedTitle | null }) => {
    const targetItem = extra?.item ?? detail();
    const state: HistoryState = {
      view: nextView,
      playing: Boolean(extra?.playing),
      id: targetItem?.id,
      mediaType: targetItem?.mediaType,
    };
    const hash = extra?.playing
      ? "#/watch"
      : nextView === "search"
        ? "#/search"
        : nextView === "detail" && targetItem
          ? `#/detail/${targetItem.mediaType}/${targetItem.id}`
          : "#/";
    try {
      window.history.pushState(state, "", hash);
    } catch {
      // Ignore restricted history API
    }
    if (!extra?.playing) {
      setNavStack((prev) => (prev[prev.length - 1] === nextView ? prev : [...prev, nextView].slice(-10)));
    }
  };

  const goHome = () => {
    setActivePlayer(null);
    setProfileOpen(false);
    setView("home");
    pushRoute("home", { item: null });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const goBack = () => {
    if (activePlayer()) {
      setActivePlayer(null);
      try {
        if ((window.history.state as HistoryState | null)?.playing) {
          window.history.back();
          return;
        }
      } catch {
        // Fallback below
      }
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

  const openPlayer = (stream: Stream) => {
    setActivePlayer(stream);
    pushRoute("detail", { playing: true, item: detail() });
  };

  const openSearch = () => {
    setProfileOpen(false);
    setActivePlayer(null);
    setView("search");
    pushRoute("search", { item: null });
    runSearch(query(), searchFilter());
  };

  const loadSeason = async (item: UnifiedTitle, seasonNum: number) => {
    setSelectedSeason(seasonNum);
    setEpisodesLoading(true);
    setSelectedEpisode(null);
    setStreams([]);
    setStreamMessage("");
    try {
      const eps = await getSeasonEpisodes(item, seasonNum, apiKeys());
      setSeasonEpisodes(eps);
      if (eps.length) {
        setSelectedEpisode(eps[0]);
        for (const ep of eps.slice(0, 5)) preloadImage(ep.thumbnailUrl);
      }
    } finally {
      setEpisodesLoading(false);
    }
  };

  const openDetail = async (item: UnifiedTitle, autoWatch = false) => {
    setProfileOpen(false);
    setActivePlayer(null);
    if (autoWatch) {
      setDetail(item);
      await handleWatch(item);
      return;
    }
    setDetailModal(item);
    setDetail(item);
    setStreams([]);
    setStreamMessage("");
    setSeasonEpisodes([]);
    setSelectedEpisode(null);
    setDetailLoading(true);

    try {
      const resolved = await resolveCatalogTitle(
        { id: item.id, mediaType: item.mediaType },
        apiKeys(),
        { includeEpisodes: true },
      );
      if (resolved) {
        setDetail(resolved);
        if (resolved.mediaType === "tv" && resolved.seasons.length) {
          await loadSeason(resolved, resolved.seasons[0].seasonNumber);
        }
        if (autoWatch) {
          await handleWatch(resolved);
        }
      }
    } catch (error) {
      setStreamMessage(error instanceof Error ? error.message : "Erro ao carregar detalhes.");
    } finally {
      setDetailLoading(false);
    }
  };

  const handleWatch = async (target?: UnifiedTitle) => {
    const item = target || detail();
    if (!item) return;
    const ep = selectedEpisode();
    const epLabel = item.mediaType === "tv" && ep ? `T${selectedSeason()}:E${ep.episodeNumber}` : undefined;
    recordWatch(item, epLabel, 0.35);

    if (!settings().apiBase || !settings().apiKey) {
      setStreamMessage("API Rust/Chave Fenix não configuradas. Abra Configurações para reproduzir arquivos.");
      return;
    }

    setStreamsLoading(true);
    setStreamMessage("");
    setStreams([]);
    try {
      if (item.mediaType === "movie") {
        const data = await api<{ streams: Stream[] }>(settings(), `/api/movies/${item.id}/streams`);
        setStreams(data.streams);
        if (data.streams.length === 1 && autoplay()) openPlayer(data.streams[0]);
        else if (!data.streams.length) setStreamMessage("Nenhum arquivo disponível para este filme no servidor.");
        else queueMicrotask(() => document.querySelector<HTMLElement>(".streams-list .stream-row")?.focus());
      } else {
        const seasonNum = selectedSeason();
        const epNum = ep?.episodeNumber || 1;
        let data = await api<{ streams: Stream[] }>(settings(), `/api/series/${item.id}/streams/${seasonNum}/${epNum}`);
        if (!data.streams.length) {
          // Verify seasons/episodes exist on backend for a clearer message
          const sData = await api<{ seasons: ApiSeason[] }>(settings(), `/api/series/${item.id}/seasons`).catch(() => ({ seasons: [] }));
          const matchedSeason = sData.seasons.find((s) => s.season_number === seasonNum);
          if (matchedSeason) {
            const epData = await api<{ episodes: ApiEpisode[] }>(settings(), `/api/seasons/${matchedSeason.id}/episodes`).catch(() => ({ episodes: [] }));
            const foundEp = epData.episodes.find((e) => e.episode_number === epNum);
            if (foundEp) {
              data = await api<{ streams: Stream[] }>(settings(), `/api/series/${item.id}/streams/${seasonNum}/${foundEp.episode_number}`);
            }
          }
        }
        setStreams(data.streams);
        if (data.streams.length === 1 && autoplay()) openPlayer(data.streams[0]);
        else if (!data.streams.length) setStreamMessage(`Nenhum arquivo retornado para T${seasonNum}:E${epNum}.`);
        else queueMicrotask(() => document.querySelector<HTMLElement>(".streams-list .stream-row")?.focus());
      }
    } catch (error) {
      setStreamMessage(error instanceof Error ? error.message : "Não foi possível consultar streams.");
    } finally {
      setStreamsLoading(false);
    }
  };

  const saveSettings = (next: Settings) => {
    setSettings(next);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    localStorage.setItem(SETTINGS_VERSION_KEY, SETTINGS_VERSION);
    setSettingsOpen(false);
    refreshHome();
    if (view() === "search") runSearch(query(), searchFilter());
  };

  const playEpisodeFromPlayer = async (ep: UnifiedEpisode) => {
    const item = detail();
    if (!item) return;
    setSelectedEpisode(ep);
    const epLabel = `T${selectedSeason()}:E${ep.episodeNumber}`;
    recordWatch(item, epLabel, 0.1);
    if (!settings().apiBase || !settings().apiKey) return;
    try {
      const data = await api<{ streams: Stream[] }>(
        settings(),
        `/api/series/${item.id}/streams/${selectedSeason()}/${ep.episodeNumber}`,
      );
      if (data.streams.length) {
        setStreams(data.streams);
        setActivePlayer(data.streams[0]);
      } else {
        setActivePlayer(null);
        setStreamMessage(`Nenhum arquivo retornado para ${epLabel}.`);
      }
    } catch (error) {
      setActivePlayer(null);
      setStreamMessage(error instanceof Error ? error.message : "Erro ao carregar próximo episódio.");
    }
  };

  // Spatial D-pad / Arrow navigation across .nav-item elements (TV-first)
  onMount(() => {
    try {
      window.history.replaceState({ view: "home" } satisfies HistoryState, "", "#/");
    } catch {
      // Ignore
    }
    refreshHome();

    const onPopState = (e: PopStateEvent) => {
      const st = (e.state as HistoryState | null) || { view: "home" };
      if (!st.playing && activePlayer()) {
        setActivePlayer(null);
        return;
      }
      setView(st.view || "home");
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen()) {
        if (e.key === "Escape") {
          setSettingsOpen(false);
          return;
        }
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
        best.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
      }
    };

    const onClickOutside = () => {
      if (profileOpen()) setProfileOpen(false);
    };

    const onScroll = () => setScrolled(window.scrollY > 20);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onClickOutside);
    onCleanup(() => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onClickOutside);
      window.clearTimeout(searchTimer);
    });
  });

  const featured = createMemo(() => home().featured);
  const showRow = (group: "continue" | "mylist" | "scifi") => {
    const f = navFilter();
    if (f === "all") return true;
    if (f === "mylist") return group === "continue" || group === "mylist";
    if (f === "movie") return group === "scifi" || group === "continue" || group === "mylist";
    return group === "continue" || group === "mylist";
  };

  const filterByNav = (items: UnifiedTitle[]) => {
    const f = navFilter();
    if (f === "tv") return items.filter((i) => i.mediaType === "tv");
    if (f === "movie") return items.filter((i) => i.mediaType === "movie");
    return items;
  };

  const categoryOptions = [
    { key: "all", label: "Todas as categorias" },
    { key: "trending-movies", label: "Filmes em alta" },
    { key: "trending-series", label: "Séries em alta" },
    { key: "action", label: "Ação" },
    { key: "comedy", label: "Comédia" },
    { key: "drama", label: "Drama" },
    { key: "scifi", label: "Ficção Científica" },
    { key: "horror", label: "Terror" },
    { key: "animation", label: "Animação" },
  ];

  const visibleRows = createMemo(() => {
    const rows = home().rows || [];
    const f = categoryFilter();
    if (f === "all") return rows;
    return rows.filter((r) => r.key === f);
  });

  return (
    <div class="app-shell">
      {/* =======================
          VIEW 1: HOME CATALOG
          ======================= */}
      <Show when={view() === "home"}>
        <div class="hero-wrapper">
          <Show when={featured()?.backdropUrl || featured()?.posterUrl}>
            {(src) => <img class="hero-bg" src={src()} alt={featured()?.title || ""} />}
          </Show>
          <div class="hero-scrim-v" />
          <div class="hero-scrim-h" />

          <header class={`topbar ${scrolled() ? "topbar--scrolled" : ""}`}>
            <div class="topbar-left">
              <button type="button" class="brand-btn nav-item focusable" onClick={() => setNavFilter("all")} aria-label="SAMFLIX">
                <img src="/logo.svg" alt="SAMFLIX" class="brand-logo" />
              </button>
              <nav class="top-nav" aria-label="Navegação principal">
                <For
                  each={[
                    { id: "all" as NavFilter, label: "Início" },
                    { id: "tv" as NavFilter, label: "Séries" },
                    { id: "movie" as NavFilter, label: "Filmes" },
                    { id: "mylist" as NavFilter, label: "Minha lista" },
                  ]}
                >
                  {(item) => (
                    <button
                      type="button"
                      class="top-nav-link nav-item focusable"
                      aria-pressed={navFilter() === item.id}
                      onClick={() => setNavFilter(item.id)}
                    >
                      {item.label}
                    </button>
                  )}
                </For>
              </nav>
            </div>

            <div class="topbar-actions">
              <button
                type="button"
                class="icon-btn nav-item focusable"
                aria-label="Pesquisar no catálogo"
                onClick={openSearch}
              >
                <SearchIcon size={22} />
              </button>

              <div class="profile-wrap" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  class="profile-toggle nav-item focusable"
                  aria-label="Perfil e preferências"
                  aria-expanded={profileOpen()}
                  onClick={() => setProfileOpen(!profileOpen())}
                >
                  <span class="profile-avatar">S</span>
                  <DropDownIcon size={18} />
                </button>

                <Show when={profileOpen()}>
                  <div class="profile-menu" role="dialog" aria-label="Preferências rápidas">
                    <div class="profile-menu__head">
                      <span class="profile-menu__title">Preferências</span>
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
                    <button
                      type="button"
                      class="profile-menu__action focusable"
                      onClick={() => {
                        setProfileOpen(false);
                        setSettingsOpen(true);
                      }}
                    >
                      <SettingsIcon size={16} />
                      <span>Configurações e APIs</span>
                    </button>
                  </div>
                </Show>
              </div>
            </div>
          </header>

          <nav class="mobile-nav no-scrollbar" aria-label="Filtros mobile">
            <For
              each={[
                { id: "all" as NavFilter, label: "Início" },
                { id: "tv" as NavFilter, label: "Séries" },
                { id: "movie" as NavFilter, label: "Filmes" },
                { id: "mylist" as NavFilter, label: "Minha lista" },
              ]}
            >
              {(item) => (
                <button
                  type="button"
                  class="chip focusable"
                  aria-pressed={navFilter() === item.id}
                  onClick={() => setNavFilter(item.id)}
                >
                  {item.label}
                </button>
              )}
            </For>
          </nav>

          <div class="hero-content">
            <Show
              when={featured()}
              fallback={
                <div class="hero-info">
                  <div class="hero-badge">
                    <img src="/icon.svg" alt="" />
                    <span>SAMFLIX</span>
                  </div>
                  <h1 class="hero-title">{homeLoading() ? "Carregando catálogo..." : "Seu catálogo pessoal."}</h1>
                  <p class="hero-overview">
                    {homeError() || "Conectado a TMDB, Fanart.tv, OMDb e TVMaze com cache local e player sem perda."}
                  </p>
                  <Show when={!hasTmdb() || homeError()}>
                    <div class="hero-actions">
                      <button type="button" class="btn btn--red focusable" onClick={() => setSettingsOpen(true)}>
                        <SettingsIcon size={18} />
                        <span>Configurar APIs</span>
                      </button>
                    </div>
                  </Show>
                </div>
              }
            >
              {(hero) => (
                <div class="hero-info">
                  <div class="hero-badge">
                    <img src="/icon.svg" alt="" />
                    <span>{hero().mediaType === "tv" ? "Série em destaque" : "Filme em destaque"}</span>
                    <Show when={hero().imdbRating}>
                      <span class="hero-badge__rating">★ {hero().imdbRating}</span>
                    </Show>
                  </div>

                  <Show
                    when={hero().logoUrl}
                    fallback={<h1 class="hero-title">{hero().title}</h1>}
                  >
                    {(logo) => <img class="hero-logo" src={logo()} alt={hero().title} />}
                  </Show>

                  <div class="hero-meta">
                    <span>{hero().mediaType === "tv" ? "Série" : "Filme"}</span>
                    <span class="hero-meta__sep">•</span>
                    <Show when={hero().genres.length > 0}>
                      <span>{hero().genres.slice(0, 2).join(" • ")}</span>
                      <span class="hero-meta__sep">•</span>
                    </Show>
                    <span>{hero().year}</span>
                    <Show when={hero().runtimeLabel && hero().runtimeLabel !== "N/D"}>
                      <span class="hero-meta__sep">•</span>
                      <span>{hero().runtimeLabel}</span>
                    </Show>
                  </div>

                  <p class="hero-overview">{hero().overview || "Sinopse não disponível."}</p>

                  <div class="hero-actions">
                    <button
                      type="button"
                      class="btn btn--primary nav-item focusable"
                      onClick={() => openDetail(hero(), true)}
                    >
                      <PlayIcon size={22} />
                      <span>Assistir</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn--secondary nav-item focusable"
                      onClick={() => openDetail(hero(), false)}
                    >
                      <InfoIcon size={20} />
                      <span>Mais informações</span>
                    </button>
                  </div>
                </div>
              )}
            </Show>
          </div>
        </div>

        <main class="catalog-main">
          <Show when={homeError() && hasTmdb()}>
            <div class="inline-banner">
              <p>{homeError()}</p>
              <button type="button" class="btn btn--secondary btn--sm focusable" onClick={() => setSettingsOpen(true)}>
                Abrir Configurações
              </button>
            </div>
          </Show>

          {/* Row 1: Continuar assistindo */}
          <Show when={showRow("continue")}>
            <section class="catalog-row" aria-label="Continuar assistindo">
              <div class="catalog-row__head">
                <h2 class="catalog-row__title">Continuar assistindo</h2>
                <div class="row-indicators" aria-hidden="true">
                  <span class="is-active" />
                  <span />
                  <span />
                </div>
              </div>
              <Show
                when={!homeLoading() || home().continueWatching.length > 0}
                fallback={
                  <div class="carousel-track no-scrollbar">
                    <For each={[1, 2, 3, 4, 5, 6]}>{() => <div class="poster-card skeleton" />}</For>
                  </div>
                }
              >
                <div class="carousel-track no-scrollbar">
                  <For each={filterByNav(home().continueWatching)}>
                    {(item) => (
                      <PosterCard
                        item={item}
                        logo={item.logoUrl || homeLogos()[`${item.mediaType}:${item.id}`] || null}
                        showProgress
                        onClick={() => openDetail(item)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </section>
          </Show>

          {/* Row 2: Minha lista */}
          <Show when={showRow("mylist")}>
            <section class="catalog-row" aria-label="Minha lista">
              <div class="catalog-row__head">
                <h2 class="catalog-row__title">Minha lista</h2>
                <div class="row-indicators" aria-hidden="true">
                  <span class="is-active" />
                  <span />
                </div>
              </div>
              <Show
                when={filterByNav(home().myList).length > 0}
                fallback={
                  <div class="inline-banner">
                    <p>Sua lista está vazia. Abra qualquer título e toque em <strong>+ Minha lista</strong>.</p>
                    <button type="button" class="btn btn--secondary btn--sm focusable" onClick={openSearch}>
                      Explorar títulos
                    </button>
                  </div>
                }
              >
                <div class="poster-grid-row">
                  <For each={filterByNav(home().myList)}>
                    {(item) => (
                      <PosterCard
                        item={item}
                        logo={item.logoUrl || homeLogos()[`${item.mediaType}:${item.id}`] || null}
                        onClick={() => openDetail(item)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </section>
          </Show>

          {/* Category filter dropdown */}
          <div class="catalog-toolbar">
            <div class="category-dropdown">
              <button
                type="button"
                class="btn btn--secondary btn--sm focusable"
                aria-expanded={categoryMenuOpen()}
                onClick={() => setCategoryMenuOpen(!categoryMenuOpen())}
              >
                <span>
                  {categoryOptions.find((c) => c.key === categoryFilter())?.label || "Todas as categorias"}
                </span>
                <DropDownIcon size={16} />
              </button>
              <Show when={categoryMenuOpen()}>
                <div class="category-menu" role="menu">
                  <For each={categoryOptions}>
                    {(opt) => (
                      <button
                        type="button"
                        class="category-menu__item focusable"
                        role="menuitem"
                        aria-pressed={categoryFilter() === opt.key}
                        onClick={() => {
                          setCategoryFilter(opt.key);
                          setCategoryMenuOpen(false);
                        }}
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>

          {/* Dynamic category rows */}
          <For each={visibleRows()}>
            {(row) => (
              <Show when={filterByNav(row.items).length > 0}>
                <section class="catalog-row" aria-label={row.title}>
                  <div class="catalog-row__head">
                    <h2 class="catalog-row__title">{row.title}</h2>
                    <div class="row-indicators" aria-hidden="true">
                      <span class="is-active" />
                      <span />
                    </div>
                  </div>
                  <Show
                    when={!homeLoading() || row.items.length > 0}
                    fallback={
                      <div class="carousel-track no-scrollbar">
                        <For each={[1, 2, 3, 4, 5, 6]}>{() => <div class="poster-card skeleton" />}</For>
                      </div>
                    }
                  >
                    <div class="carousel-track no-scrollbar">
                      <For each={filterByNav(row.items)}>
                        {(item, idx) => (
                          <PosterCard
                            item={item}
                            logo={homeLogos()[`${item.mediaType}:${item.id}`] || item.logoUrl || null}
                            featuredBadge={idx() === 0}
                            onClick={() => openDetail(item)}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </Show>
            )}
          </For>
        </main>

        <footer class="site-footer">
          <div class="site-footer__social">
            <span class="site-footer__social-icon" aria-hidden="true">f</span>
            <span class="site-footer__social-icon" aria-hidden="true">in</span>
            <span class="site-footer__social-icon" aria-hidden="true">x</span>
            <span class="site-footer__social-icon" aria-hidden="true">yt</span>
          </div>
          <div class="site-footer__cols">
            <div class="site-footer__col">
              <a href="#" class="site-footer__link">Audio Description</a>
              <a href="#" class="site-footer__link">Investor Relations</a>
              <a href="#" class="site-footer__link">Legal Notices</a>
            </div>
            <div class="site-footer__col">
              <a href="#" class="site-footer__link">Help Center</a>
              <a href="#" class="site-footer__link">Jobs</a>
              <a href="#" class="site-footer__link">Cookie Preferences</a>
            </div>
            <div class="site-footer__col">
              <a href="#" class="site-footer__link">Gift Cards</a>
              <a href="#" class="site-footer__link">Terms of Use</a>
              <a href="#" class="site-footer__link">Corporate Information</a>
            </div>
            <div class="site-footer__col">
              <a href="#" class="site-footer__link">Media Center</a>
              <a href="#" class="site-footer__link">Privacy</a>
              <a href="#" class="site-footer__link">Contact Us</a>
            </div>
          </div>
          <p class="site-footer__copy">© 1997-2026 SAMFLIX, Inc.</p>
        </footer>
      </Show>

      {/* =======================
          VIEW 2: SEARCH PAGE
          ======================= */}
      <Show when={view() === "search"}>
        <div class="page-container">
          <header class="page-header">
            <div class="page-header__left">
              <button
                type="button"
                class="btn btn--secondary btn--sm nav-item focusable"
                onClick={goBack}
              >
                <ArrowBackIcon size={18} />
                <span>VOLTAR</span>
              </button>
              <button
                type="button"
                class="brand-btn nav-item focusable"
                onClick={goHome}
                aria-label="SAMFLIX"
              >
                <img src="/logo.svg" alt="SAMFLIX" class="brand-logo brand-logo--lg" />
              </button>
            </div>

            <button
              type="button"
              class="icon-btn icon-btn--muted nav-item focusable"
              aria-label="Configurações"
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon size={22} />
            </button>
          </header>

          <form
            class="search-form"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              window.clearTimeout(searchTimer);
              runSearch(query(), searchFilter());
            }}
          >
            <span class="search-form__icon">
              <SearchIcon size={22} />
            </span>
            <input
              type="search"
              class="nav-item"
              value={query()}
              aria-label="Digite o que quer assistir"
              placeholder="Digite o que quer assistir..."
              autocomplete="off"
              autofocus
              onInput={(e) => handleSearchInput(e.currentTarget.value)}
            />
          </form>

          <div class="search-toolbar">
            <div class="chip-group" role="group" aria-label="Filtrar por tipo">
              <For
                each={[
                  { id: "all" as SearchFilter, label: "Todos" },
                  { id: "tv" as SearchFilter, label: "Séries" },
                  { id: "movie" as SearchFilter, label: "Filmes" },
                ]}
              >
                {(chip) => (
                  <button
                    type="button"
                    class="chip nav-item focusable"
                    aria-pressed={searchFilter() === chip.id}
                    onClick={() => {
                      setSearchFilter(chip.id);
                      runSearch(query(), chip.id);
                    }}
                  >
                    {chip.label}
                  </button>
                )}
              </For>
            </div>

            <div class="results-heading">
              <h1>Resultados</h1>
              <span class="results-count">({searchResults().length})</span>
            </div>
          </div>

          <Show when={searchError()}>
            <div class="inline-banner">
              <p>{searchError()}</p>
              <button type="button" class="btn btn--secondary btn--sm focusable" onClick={() => setSettingsOpen(true)}>
                Configurações
              </button>
            </div>
          </Show>

          <Show
            when={!searchLoading()}
            fallback={
              <div class="results-grid">
                <For each={[1, 2, 3, 4, 5, 6]}>
                  {() => <div class="result-card__frame skeleton" />}
                </For>
              </div>
            }
          >
            <Show
              when={searchResults().length > 0}
              fallback={
                <div class="empty-box">
                  <p>
                    {query().trim()
                      ? `Nenhum resultado encontrado para "${query().trim()}".`
                      : "Nenhum título disponível para este filtro."}
                  </p>
                  <button
                    type="button"
                    class="btn btn--red focusable"
                    onClick={() => {
                      setQuery("");
                      setSearchFilter("all");
                      runSearch("", "all");
                    }}
                  >
                    Limpar busca
                  </button>
                </div>
              }
            >
              <div class="results-grid">
                <For each={searchResults()}>
                  {(item) => (
                    <button
                      type="button"
                      class="result-card nav-item"
                      onClick={() => openDetail(item)}
                    >
                      <div class="result-card__frame">
                        <Show
                          when={item.posterUrl}
                          fallback={<div class="poster-card__fallback">{item.title}</div>}
                        >
                          {(src) => <img src={src()} alt={`Pôster de ${item.title}`} loading="lazy" />}
                        </Show>
                      </div>
                      <div class="result-card__meta">
                        <h2>{item.title}</h2>
                        <p>
                          {item.mediaType === "tv" ? "Série" : "Filme"}
                          {item.year ? ` · ${item.year}` : ""}
                        </p>
                      </div>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </Show>

      {/* =======================
          VIEW 3: DETAIL PAGE
          ======================= */}
      <Show when={detailModal() && detail()}>
        {(item) => (
          <div class="modal-backdrop" onClick={() => { setDetailModal(null); setDetail(null); }}>
          <div class="detail-page" onClick={(e) => e.stopPropagation()}>
            <div class="detail-backdrop" aria-hidden="true">
              <Show when={item().backdropUrl || item().posterUrl}>
                {(src) => <img src={src()} alt="" />}
              </Show>
              <div class="detail-backdrop__scrim-h" />
              <div class="detail-backdrop__scrim-v" />
            </div>

            <div class="detail-container">
              <button
                type="button"
                class="modal-close-btn nav-item focusable"
                aria-label="Fechar"
                onClick={() => { setDetailModal(null); setDetail(null); }}
              >
                <CloseIcon size={22} />
              </button>

              <section class="detail-hero" aria-label="Detalhes do título">
                <div class="detail-poster">
                  <Show
                    when={item().posterUrl || item().backdropUrl}
                    fallback={<div class="poster-card__fallback">{item().title}</div>}
                  >
                    {(src) => <img src={src()} alt={`Pôster de ${item().title}`} />}
                  </Show>
                </div>

                <div class="detail-info">
                  <Show
                    when={item().logoUrl}
                    fallback={<h1 class="detail-title">{item().title}</h1>}
                  >
                    {(logo) => <img class="detail-logo" src={logo()} alt={item().title} />}
                  </Show>

                  <div class="meta-row">
                    <span class="meta-item meta-item--rating" title={item().imdbRatingSource === "omdb" ? "Nota oficial IMDb (OMDb)" : "Nota TMDB"}>
                      <span class="meta-star">
                        <StarIcon size={18} />
                      </span>
                      <span>{item().imdbRating || (detailLoading() ? "..." : "N/D")}</span>
                    </span>
                    <span class="meta-sep" aria-hidden="true">|</span>
                    <span class="meta-item">
                      <CalendarIcon size={17} />
                      <span>{item().yearLabel || item().year || "N/D"}</span>
                    </span>
                    <span class="meta-sep" aria-hidden="true">|</span>
                    <span class="meta-item">
                      {item().mediaType === "tv" ? <TvIcon size={17} /> : <FilmIcon size={17} />}
                      <span>{item().mediaType === "tv" ? "Série" : "Filme"}</span>
                    </span>
                    <span class="meta-sep" aria-hidden="true">|</span>
                    <span class="meta-item">
                      <ClockIcon size={17} />
                      <span>{item().runtimeLabel}</span>
                    </span>
                  </div>

                  <Show when={item().tagline}>
                    <p class="detail-tagline">{item().tagline}</p>
                  </Show>
                  <p class="detail-synopsis">
                    {item().overview || (detailLoading() ? "Carregando sinopse..." : "Sinopse não disponível.")}
                  </p>

                  <Show when={item().genres.length > 0}>
                    <div class="genre-row">
                      <For each={item().genres}>{(g) => <span class="genre-tag">{g}</span>}</For>
                    </div>
                  </Show>

                  <div class="detail-actions">
                    <button
                      type="button"
                      class="btn btn--primary btn--wide nav-item focusable"
                      disabled={streamsLoading()}
                      onClick={() => handleWatch(item())}
                    >
                      <PlayIcon size={20} />
                      <span>{streamsLoading() ? "BUSCANDO..." : "ASSISTIR"}</span>
                    </button>

                    <button
                      type="button"
                      class="btn btn--secondary nav-item focusable"
                      onClick={() => toggleMyList(item())}
                    >
                      <Show when={isInMyList(item())} fallback={<PlusIcon size={18} />}>
                        <CheckIcon size={18} />
                      </Show>
                      <span>{isInMyList(item()) ? "NA MINHA LISTA" : "MINHA LISTA"}</span>
                    </button>

                  </div>
                </div>
              </section>

              <Show when={streamMessage()}>
                <div class="inline-banner">
                  <p>{streamMessage()}</p>
                  <button type="button" class="btn btn--secondary btn--sm focusable" onClick={() => setSettingsOpen(true)}>
                    Configurações
                  </button>
                </div>
              </Show>

              <Show when={streams().length > 0}>
                <div class="streams-panel">
                  <div class="streams-panel__head">
                    <h3>Fontes disponíveis ({streams().length})</h3>
                    <span class="streams-panel__hint">Use as setas e Enter para escolher</span>
                  </div>
                  <div class="streams-list">
                    <For each={streams()}>
                      {(stream) => (
                        <button type="button" class="stream-row nav-item focusable" onClick={() => openPlayer(stream)}>
                          <strong>{stream.quality || "Original"}</strong>
                          <span>{stream.file_name}</span>
                          <small>
                            {bytes(stream.size_bytes)} · {stream.mime_type}
                          </small>
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>

              {/* Seasons & Episodes (TVMaze + TMDB fallback) */}
              <Show when={item().mediaType === "tv"}>
                <main class="episodes-section">
                  <div class="episodes-head">
                    <h2>Temporadas</h2>
                    <span class="episodes-selected-label">
                      Temporada {selectedSeason()}
                      {selectedEpisode() ? ` · Episódio ${selectedEpisode()!.episodeNumber} selecionado` : ""}
                    </span>
                  </div>

                  <Show when={item().seasons.length > 1}>
                    <div class="season-chips no-scrollbar">
                      <For each={item().seasons}>
                        {(s) => (
                          <button
                            type="button"
                            class="chip nav-item focusable"
                            aria-pressed={selectedSeason() === s.seasonNumber}
                            onClick={() => loadSeason(item(), s.seasonNumber)}
                          >
                            {s.name || `Temporada ${s.seasonNumber}`}
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>

                  <Show
                    when={!episodesLoading()}
                    fallback={
                      <div class="episodes-grid">
                        <For each={[1, 2, 3, 4, 5]}>{() => <div class="episode-frame skeleton" />}</For>
                      </div>
                    }
                  >
                    <Show
                      when={seasonEpisodes().length > 0}
                      fallback={
                        <div class="empty-box">
                          <p>Nenhum episódio encontrado para esta temporada.</p>
                        </div>
                      }
                    >
                      <div class="episodes-grid">
                        <For each={seasonEpisodes()}>
                          {(ep) => (
                            <button
                              type="button"
                              class="episode-card nav-item focusable"
                              aria-pressed={selectedEpisode()?.episodeNumber === ep.episodeNumber}
                              onClick={() => setSelectedEpisode(ep)}
                            >
                              <div class="episode-frame">
                                <Show
                                  when={ep.thumbnailUrl || item().backdropUrl}
                                  fallback={<div class="poster-card__fallback">Ep {ep.episodeNumber}</div>}
                                >
                                  {(src) => (
                                    <img
                                      src={src()}
                                      alt={`Episódio ${ep.episodeNumber}: ${ep.name}`}
                                      loading="lazy"
                                    />
                                  )}
                                </Show>
                              </div>
                              <div class="episode-meta">
                                <h3>Episódio {ep.episodeNumber}</h3>
                                <p class="episode-meta__name">{ep.name}</p>
                                <Show when={ep.overview && ep.overview !== "Sinopse não disponível."}>
                                  <p class="episode-meta__overview">{ep.overview}</p>
                                </Show>
                              </div>
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </Show>
                </main>
              </Show>

              <section class="detail-similar" aria-label="Títulos semelhantes">
                <h2 class="catalog-row__title">Títulos semelhantes</h2>
                <div class="carousel-track no-scrollbar">
                  <For each={(() => {
                    const g = (item().genres || []).map((x) => x.toLowerCase());
                    const flat = (home().rows || []).flatMap((r) => r.items || []);
                    const seen = new Set();
                    const out: UnifiedTitle[] = [];
                    for (const t of flat) {
                      if (t.id === item().id || seen.has(t.id)) continue;
                      const tg = (t.genres || []).map((x) => x.toLowerCase());
                      if (g.length && !tg.some((x) => g.includes(x))) continue;
                      seen.add(t.id);
                      out.push(t);
                      if (out.length >= 12) break;
                    }
                    return out;
                  })()}>
                    {(t) => (
                      <PosterCard
                        item={t}
                        logo={homeLogos()[`${t.mediaType}:${t.id}`] || t.logoUrl || null}
                        onClick={() => openDetail(t)}
                      />
                    )}
                  </For>
                </div>
              </section>
            </div>
          </div>
          </div>
        )}
      </Show>

      {/* Player Modal */}
      <Show when={activePlayer()}>
        {(stream) => (
          <Show when={detail()}>
            {(item) => {
              const ep = selectedEpisode();
              const subtitle =
                item().mediaType === "tv" && ep
                  ? `T${selectedSeason()}:E${ep.episodeNumber} · ${ep.name}`
                  : item().yearLabel || stream().quality || "Original";
              return (
                <Player
                  settings={settings()}
                  stream={stream()}
                  streams={streams()}
                  title={item().title}
                  subtitle={subtitle}
                  posterUrl={ep?.thumbnailUrl || item().backdropUrl || item().posterUrl}
                  episodes={item().mediaType === "tv" ? seasonEpisodes() : []}
                  currentEpisodeNumber={ep?.episodeNumber}
                  seasonNumber={selectedSeason()}
                  onSelectStream={(nextStream) => setActivePlayer(nextStream)}
                  onSelectEpisode={playEpisodeFromPlayer}
                  onProgress={(ratio) => {
                    const epLabel = item().mediaType === "tv" && ep ? `T${selectedSeason()}:E${ep.episodeNumber}` : undefined;
                    recordWatch(item(), epLabel, ratio);
                  }}
                  onClose={goBack}
                  onGoHome={goHome}
                />
              );
            }}
          </Show>
        )}
      </Show>

      {/* Settings Modal */}
      <Show when={settingsOpen()}>
        <SettingsModal
          value={settings()}
          onSave={saveSettings}
          onClose={() => setSettingsOpen(false)}
        />
      </Show>
    </div>
  );
}

function PosterCard(props: {
  item: UnifiedTitle;
  logo: string | null;
  showProgress?: boolean;
  featuredBadge?: boolean;
  onClick: () => void;
}) {
  const progressPct = () => {
    const p = props.item.progress;
    if (!p || !Number.isFinite(p)) return 0;
    return Math.min(100, Math.max(8, Math.round(p * 100)));
  };

  return (
    <button
      type="button"
      class="poster-card nav-item"
      aria-label={props.item.title}
      onClick={props.onClick}
    >
      <Show
        when={props.item.backdropUrl || props.item.posterUrl}
        fallback={<div class="poster-card__fallback">{props.item.title}</div>}
      >
        {(src) => <img class="poster-card__img" src={src()} alt={props.item.title} loading="lazy" />}
      </Show>
      <div class="poster-card__scrim" />
      <Show when={props.featuredBadge}>
        <img class="poster-card__brand" src="/icon.svg" alt="" />
      </Show>
      <Show
        when={props.logo}
        fallback={
          <span class={`poster-card__label ${props.showProgress && progressPct() > 0 ? "poster-card__label--above-bar" : ""}`}>
            {props.item.title}
            {props.item.episodeLabel ? ` · ${props.item.episodeLabel}` : ""}
          </span>
        }
      >
        {(logo) => (
          <img
            class="poster-card__logo"
            src={logo()}
            alt={props.item.title}
            style={{ bottom: props.showProgress && progressPct() > 0 ? "16px" : "12px" }}
          />
        )}
      </Show>
      <Show when={props.showProgress && progressPct() > 0}>
        <div class="poster-card__progress">
          <div style={{ transform: `scaleX(${progressPct() / 100})` }} />
        </div>
      </Show>
    </button>
  );
}

function SettingsModal(props: { value: Settings; onSave: (value: Settings) => void; onClose: () => void }) {
  const [form, setForm] = createSignal<Settings>({ ...props.value });
  const [cacheCount, setCacheCount] = createSignal(getCacheStats().entries);
  const [notice, setNotice] = createSignal("");

  const set = (key: keyof Settings, value: string) => setForm({ ...form(), [key]: value });

  return (
    <div class="modal-backdrop" onClick={props.onClose}>
      <div class="modal-card" role="dialog" aria-label="Configurações" onClick={(e) => e.stopPropagation()}>
        <div class="modal-head">
          <h2>Configurações e APIs</h2>
          <button type="button" class="icon-btn nav-item focusable" aria-label="Fechar" onClick={props.onClose}>
            <CloseIcon size={20} />
          </button>
        </div>

        <p class="modal-note">
          As chaves ficam salvas apenas neste navegador (ou vêm do build via <code>VITE_*</code>). Cache local ativo ({cacheCount()} itens).
        </p>

        <form
          class="settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            props.onSave(form());
          }}
        >
          <label>
            Token TMDB (Bearer JWT ou API Key v3)
            <input
              type="password"
              value={form().tmdbToken}
              placeholder="eyJ... ou chave v3"
              autocomplete="off"
              onInput={(e) => set("tmdbToken", e.currentTarget.value)}
            />
          </label>
          <label>
            Chave Fanart.tv
            <input
              type="password"
              value={form().fanartKey}
              placeholder="Fanart API key"
              autocomplete="off"
              onInput={(e) => set("fanartKey", e.currentTarget.value)}
            />
          </label>
          <label>
            Chave OMDb
            <input
              type="password"
              value={form().omdbKey}
              placeholder="OMDb API key"
              autocomplete="off"
              onInput={(e) => set("omdbKey", e.currentTarget.value)}
            />
          </label>
          <label>
            Chave TVMaze (opcional — lookup de episódios é público)
            <input
              type="password"
              value={form().tvmazeKey}
              placeholder="Opcional"
              autocomplete="off"
              onInput={(e) => set("tvmazeKey", e.currentTarget.value)}
            />
          </label>
          <label>
            API Rust (FenixPlayer)
            <input
              type="url"
              value={form().apiBase}
              placeholder="https://api.seu-dominio"
              onInput={(e) => set("apiBase", e.currentTarget.value)}
            />
          </label>
          <label>
            Chave Fenix
            <input
              type="password"
              value={form().apiKey}
              placeholder="Bearer key da API Rust"
              autocomplete="off"
              onInput={(e) => set("apiKey", e.currentTarget.value)}
            />
          </label>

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
            <button type="submit" class="btn btn--red nav-item focusable">
              Salvar e atualizar
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
