import {
  buildContentSlug,
  candidatesForSegment,
  contentKindFromMedia,
  encodeContentId,
  getContentSpec,
  matchesContentSegment,
  parseIdSegment,
  resolveSegmentKind,
  type ContentKind,
  type PlaybackUnit,
} from "./content.ts";

export type AppView =
  | "home"
  | "catalog"
  | "search"
  | "detail"
  | "admin"
  | "notfound"
  | "mylist"
  | "categories"
  | "history"
  | "news";

export type ParsedRoute =
  | { view: "home"; canonicalPath: "/" }
  | { view: "catalog"; filter: "movie" | "tv" | "anime"; canonicalPath: string }
  | { view: "search"; query: string; filter: string; genre: string; canonicalPath: string }
  | { view: "admin"; canonicalPath: "/admin" }
  | { view: "mylist"; canonicalPath: "/minha-lista" }
  | { view: "categories"; canonicalPath: "/categorias" }
  | { view: "history"; canonicalPath: "/historico" }
  | { view: "news"; canonicalPath: "/novidades" }
  | { view: "notfound"; reason: "not_found" | "invalid_id" | "unimplemented_type"; canonicalPath?: string }
  | {
      view: "detail";
      kind: ContentKind;
      id: number;
      sqid: string;
      slug: string | null;
      implemented: boolean;
      legacy: boolean;
      canonicalPath: string;
    }
  | {
      view: "watch";
      kind: ContentKind;
      id: number;
      sqid: string;
      unit: PlaybackUnit;
      implemented: boolean;
      legacy: boolean;
      canonicalPath: string;
    };

export type HistoryState = {
  view: AppView;
  playing?: boolean;
  id?: number;
  kind?: ContentKind;
  mediaType?: "movie" | "tv";
  season?: number;
  episode?: number;
  module?: number;
  lesson?: number;
  chapter?: number;
  fromCatalog?: boolean;
  fromDetail?: boolean;
};

function parsePositiveInt(raw: string | null, allowZero = false): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n)) return null;
  if (allowZero ? n < 0 : n <= 0) return null;
  return n;
}

export function parsePlaybackUnit(
  kind: ContentKind,
  searchParams: URLSearchParams,
): PlaybackUnit | null {
  const spec = getContentSpec(kind);
  switch (spec.unitMode) {
    case "standalone":
      return { mode: "standalone" };
    case "episodic": {
      const seasonRaw = searchParams.get("season");
      const episodeRaw = searchParams.get("episode");
      const season = seasonRaw === null ? 1 : parsePositiveInt(seasonRaw, true);
      const episode = episodeRaw === null ? 1 : parsePositiveInt(episodeRaw, false);
      if (season === null || episode === null) return null;
      return { mode: "episodic", season, episode };
    }
    case "course": {
      const moduleRaw = searchParams.get("module") ?? searchParams.get("season");
      const lessonRaw = searchParams.get("lesson") ?? searchParams.get("episode");
      const moduleNum = moduleRaw === null ? 1 : parsePositiveInt(moduleRaw, false);
      const lessonNum = lessonRaw === null ? 1 : parsePositiveInt(lessonRaw, false);
      if (moduleNum === null || lessonNum === null) return null;
      return { mode: "course", module: moduleNum, lesson: lessonNum };
    }
    case "chapter": {
      const chapterRaw = searchParams.get("chapter") ?? searchParams.get("episode");
      const chapter = chapterRaw === null ? 1 : parsePositiveInt(chapterRaw, false);
      if (chapter === null) return null;
      return { mode: "chapter", chapter };
    }
  }
}

export function buildDetailPath(
  kind: ContentKind,
  id: number,
  title?: string,
): string {
  const spec = getContentSpec(kind);
  const slugAndSqid = buildContentSlug(title, kind, id);
  return `/${spec.segment}/${slugAndSqid}`;
}

export function buildWatchPath(
  kind: ContentKind,
  id: number,
  unit?: PlaybackUnit,
): string {
  const spec = getContentSpec(kind);
  const sqid = encodeContentId(kind, id);
  const base = `/watch/${spec.segment}/${sqid}`;
  if (!unit || unit.mode === "standalone") return base;
  const qs = new URLSearchParams();
  if (unit.mode === "episodic") {
    qs.set("season", String(unit.season));
    qs.set("episode", String(unit.episode));
  } else if (unit.mode === "course") {
    qs.set("module", String(unit.module));
    qs.set("lesson", String(unit.lesson));
  } else if (unit.mode === "chapter") {
    qs.set("chapter", String(unit.chapter));
  }
  const query = qs.toString();
  return query ? `${base}?${query}` : base;
}

export function buildSearchPath(query?: string, filter?: string, genre?: string): string {
  const qs = new URLSearchParams();
  if (query && query.trim()) qs.set("q", query.trim());
  if (filter && filter !== "all") qs.set("type", filter);
  if (genre && genre.trim()) qs.set("genre", genre.trim());
  const s = qs.toString();
  return s ? `/search?${s}` : "/search";
}

export function buildApiContentBase(kind: ContentKind, id: number): string {
  const spec = getContentSpec(kind);
  const sqid = encodeContentId(kind, id);
  return `/api/content/${spec.segment}/${sqid}`;
}

export function buildApiStreamsPath(
  kind: ContentKind,
  id: number,
  unit: PlaybackUnit,
  extra?: { imdbId?: string | null; title?: string | null },
): string {
  const qs = new URLSearchParams();
  if (unit.mode === "episodic") {
    qs.set("season", String(unit.season));
    qs.set("episode", String(unit.episode));
  } else if (unit.mode === "course") {
    qs.set("module", String(unit.module));
    qs.set("lesson", String(unit.lesson));
  } else if (unit.mode === "chapter") {
    qs.set("chapter", String(unit.chapter));
  }
  const spec = getContentSpec(kind);
  if (spec.isAnime) qs.set("anime", "1");
  if (extra?.imdbId) qs.set("imdb_id", extra.imdbId);
  const titleVal = (extra?.title || "").trim();
  if (titleVal) qs.set("title", titleVal);
  const query = qs.toString();
  return `${buildApiContentBase(kind, id)}/streams${query ? `?${query}` : ""}`;
}

export function parseAppRoute(pathname: string, search = ""): ParsedRoute {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname || "/";
  const qs = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);

  if (cleanPath === "/" || cleanPath === "/index.html") {
    return { view: "home", canonicalPath: "/" };
  }
  if (cleanPath === "/404") {
    return { view: "notfound", reason: "not_found" };
  }
  if (cleanPath === "/admin") {
    return { view: "admin", canonicalPath: "/admin" };
  }
  if (cleanPath === "/search") {
    const query = qs.get("q") || "";
    const filter = qs.get("type") || "all";
    const genre = qs.get("genre") || "";
    return { view: "search", query, filter, genre, canonicalPath: buildSearchPath(query, filter, genre) };
  }
  if (cleanPath === "/filmes") {
    return { view: "catalog", filter: "movie", canonicalPath: "/filmes" };
  }
  if (cleanPath === "/series") {
    return { view: "catalog", filter: "tv", canonicalPath: "/series" };
  }
  if (cleanPath === "/animes") {
    return { view: "catalog", filter: "anime", canonicalPath: "/animes" };
  }
  if (cleanPath === "/minha-lista") {
    return { view: "mylist", canonicalPath: "/minha-lista" };
  }
  if (cleanPath === "/categorias") {
    return { view: "categories", canonicalPath: "/categorias" };
  }
  if (cleanPath === "/historico") {
    return { view: "history", canonicalPath: "/historico" };
  }
  if (cleanPath === "/novidades") {
    return { view: "news", canonicalPath: "/novidades" };
  }

  const parts = cleanPath.split("/").filter(Boolean);

  // Legacy `/title/{movie|tv}/{id}` route compatibility
  if (parts.length === 3 && parts[0] === "title") {
    const legacyType = parts[1];
    if (legacyType !== "movie" && legacyType !== "tv") {
      return { view: "notfound", reason: "not_found" };
    }
    const parsedId = parseIdSegment(parts[2]);
    if (!parsedId) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const kind = parsedId.kind ?? contentKindFromMedia(legacyType, false);
    const sqid = parsedId.sqid ?? encodeContentId(kind, parsedId.id);
    return {
      view: "detail",
      kind,
      id: parsedId.id,
      sqid,
      slug: parsedId.slug,
      implemented: getContentSpec(kind).implemented,
      legacy: true,
      canonicalPath: buildDetailPath(kind, parsedId.id),
    };
  }

  // Watch routes: `/watch/{tipo}/{id}`
  if (parts[0] === "watch") {
    if (parts.length !== 3) {
      return { view: "notfound", reason: "not_found" };
    }
    const kindSegment = parts[1];
    const idSegment = parts[2];
    const candidates = candidatesForSegment(kindSegment);
    if (!candidates.length) {
      return { view: "notfound", reason: "not_found" };
    }
    const parsedId = parseIdSegment(idSegment);
    if (!parsedId) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const hasUnitParams =
      qs.has("season") || qs.has("episode") || qs.has("module") || qs.has("lesson") || qs.has("chapter");
    const kind = parsedId.kind ?? resolveSegmentKind(kindSegment, hasUnitParams);
    if (!kind || !matchesContentSegment(kind, kindSegment)) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const spec = getContentSpec(kind);
    const unit = parsePlaybackUnit(kind, qs);
    if (!unit) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const sqid = parsedId.sqid ?? encodeContentId(kind, parsedId.id);
    return {
      view: "watch",
      kind,
      id: parsedId.id,
      sqid,
      unit,
      implemented: spec.implemented,
      legacy: parsedId.isLegacyNumeric || spec.segment !== kindSegment.toLowerCase(),
      canonicalPath: buildWatchPath(kind, parsedId.id, unit),
    };
  }

  // Semantic content detail routes: `/{tipo}/{slug}-{sqid}` or `/{tipo}/{sqid}`
  if (parts.length === 2) {
    const kindSegment = parts[0];
    const idSegment = parts[1];
    const candidates = candidatesForSegment(kindSegment);
    if (!candidates.length) {
      return { view: "notfound", reason: "not_found" };
    }
    const parsedId = parseIdSegment(idSegment);
    if (!parsedId) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const kind = parsedId.kind ?? resolveSegmentKind(kindSegment, false);
    if (!kind || !matchesContentSegment(kind, kindSegment)) {
      return { view: "notfound", reason: "invalid_id" };
    }
    const spec = getContentSpec(kind);
    const sqid = parsedId.sqid ?? encodeContentId(kind, parsedId.id);
    const canonicalPath = parsedId.slug
      ? `/${spec.segment}/${parsedId.slug}-${sqid}`
      : `/${spec.segment}/${sqid}`;
    return {
      view: "detail",
      kind,
      id: parsedId.id,
      sqid,
      slug: parsedId.slug,
      implemented: spec.implemented,
      legacy: parsedId.isLegacyNumeric || spec.segment !== kindSegment.toLowerCase(),
      canonicalPath,
    };
  }

  return { view: "notfound", reason: "not_found" };
}

export function unitFromHistoryState(kind: ContentKind, state: HistoryState | null | undefined): PlaybackUnit {
  const spec = getContentSpec(kind);
  if (spec.unitMode === "episodic") {
    return {
      mode: "episodic",
      season: state?.season && state.season >= 0 ? state.season : 1,
      episode: state?.episode && state.episode > 0 ? state.episode : 1,
    };
  }
  if (spec.unitMode === "course") {
    return {
      mode: "course",
      module: state?.module && state.module > 0 ? state.module : 1,
      lesson: state?.lesson && state.lesson > 0 ? state.lesson : 1,
    };
  }
  if (spec.unitMode === "chapter") {
    return {
      mode: "chapter",
      chapter: state?.chapter && state.chapter > 0 ? state.chapter : 1,
    };
  }
  return { mode: "standalone" };
}

export function historyStateForDetail(
  kind: ContentKind,
  id: number,
  fromCatalog: boolean,
): HistoryState {
  const spec = getContentSpec(kind);
  return {
    view: "detail",
    playing: false,
    id,
    kind,
    mediaType: spec.tmdbType ?? undefined,
    fromCatalog,
  };
}

export function historyStateForWatch(
  kind: ContentKind,
  id: number,
  unit: PlaybackUnit,
  fromDetail: boolean,
): HistoryState {
  const spec = getContentSpec(kind);
  const state: HistoryState = {
    view: "detail",
    playing: true,
    id,
    kind,
    mediaType: spec.tmdbType ?? undefined,
    fromDetail,
  };
  if (unit.mode === "episodic") {
    state.season = unit.season;
    state.episode = unit.episode;
  } else if (unit.mode === "course") {
    state.module = unit.module;
    state.lesson = unit.lesson;
  } else if (unit.mode === "chapter") {
    state.chapter = unit.chapter;
  }
  return state;
}

export type HistoryPort = {
  location: { pathname: string; search: string };
  state: HistoryState | null;
  pushState: (state: HistoryState, path: string) => void;
  replaceState: (state: HistoryState, path: string) => void;
};

/**
 * Push a new history entry only when the target URL or state actually changed,
 * preventing duplicate entries on repeated clicks or re-renders.
 */
export function commitHistoryPush(port: HistoryPort, state: HistoryState, targetPath: string): boolean {
  const currentFull = `${port.location.pathname || "/"}${port.location.search || ""}`;
  const curState = port.state;
  const sameUrl = currentFull === targetPath;
  const sameState =
    Boolean(curState) &&
    curState!.view === state.view &&
    Boolean(curState!.playing) === Boolean(state.playing) &&
    curState!.id === state.id &&
    curState!.kind === state.kind &&
    curState!.season === state.season &&
    curState!.episode === state.episode;

  if (sameUrl && sameState) {
    return false;
  }
  if (sameUrl) {
    port.replaceState(state, targetPath);
    return false;
  }
  port.pushState(state, targetPath);
  return true;
}
