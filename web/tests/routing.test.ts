import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTENT_REGISTRY,
  buildContentSlug,
  contentKindFromMedia,
  decodeContentId,
  encodeContentId,
  parseIdSegment,
  resolveSegmentKind,
  slugifyTitle,
} from "../src/content.ts";
import {
  buildApiStreamsPath,
  buildDetailPath,
  buildWatchPath,
  commitHistoryPush,
  historyStateForDetail,
  historyStateForWatch,
  parseAppRoute,
  type HistoryPort,
  type HistoryState,
} from "../src/routing.ts";

function createMockHistory(initialPath = "/") {
  const url = new URL(initialPath, "https://matflix.example");
  const entries: { path: string; state: HistoryState | null }[] = [
    { path: url.pathname + url.search, state: { view: "home" } },
  ];
  let index = 0;

  const port: HistoryPort = {
    get location() {
      const cur = new URL(entries[index].path, "https://matflix.example");
      return { pathname: cur.pathname, search: cur.search };
    },
    get state() {
      return entries[index].state;
    },
    pushState(state, path) {
      entries.splice(index + 1);
      entries.push({ path, state });
      index = entries.length - 1;
    },
    replaceState(state, path) {
      entries[index] = { path, state };
    },
  };

  return {
    port,
    entries,
    current: () => entries[index],
    back: () => {
      assert.ok(index > 0, "cannot go back past root");
      index -= 1;
      return entries[index];
    },
    forward: () => {
      assert.ok(index + 1 < entries.length, "cannot go forward");
      index += 1;
      return entries[index];
    },
  };
}

test("content registry validates current and future content kinds", () => {
  const codes = new Set(CONTENT_REGISTRY.map((s) => s.code));
  assert.equal(codes.size, CONTENT_REGISTRY.length);
  assert.equal(resolveSegmentKind("filmes", false), "movie");
  assert.equal(resolveSegmentKind("series", true), "series");
  assert.equal(resolveSegmentKind("animes", false), "anime_movie");
  assert.equal(resolveSegmentKind("animes", true), "anime_series");
  assert.equal(resolveSegmentKind("cursos", false), "course");
  assert.equal(resolveSegmentKind("documentarios", false), "documentary");
  assert.equal(resolveSegmentKind("shows", false), "show");
  assert.equal(resolveSegmentKind("podcasts", false), "podcast");
  assert.equal(resolveSegmentKind("desconhecido", false), null);
  assert.equal(contentKindFromMedia("movie", false), "movie");
  assert.equal(contentKindFromMedia("tv", true), "anime_series");
});

test("Sqids encoding and decoding isolate namespaces across content types", () => {
  const movie = encodeContentId("movie", 550);
  const series = encodeContentId("series", 550);
  const animeMovie = encodeContentId("anime_movie", 550);
  const animeSeries = encodeContentId("anime_series", 550);
  const course = encodeContentId("course", 550);

  const unique = new Set([movie, series, animeMovie, animeSeries, course]);
  assert.equal(unique.size, 5);
  for (const s of unique) assert.ok(s.length >= 6);

  // Golden parity vectors verified against Rust `sqids = "0.4.2"`
  assert.equal(movie, "pndxHh");
  assert.equal(series, "4tDMQe");
  assert.equal(animeMovie, "cRVArv");
  assert.equal(animeSeries, "3t6Lcf");
  assert.equal(course, "Um7Rzv");
  assert.equal(encodeContentId("movie", 286217), "fqpuMsH");
  assert.equal(encodeContentId("series", 1396), "uG0cpK");
  assert.equal(encodeContentId("anime_series", 37854), "mO5ll5");

  assert.deepEqual(decodeContentId(movie), { kind: "movie", id: 550 });
  assert.deepEqual(decodeContentId(series), { kind: "series", id: 550 });
  assert.deepEqual(decodeContentId(animeMovie), { kind: "anime_movie", id: 550 });
  assert.deepEqual(decodeContentId(animeSeries), { kind: "anime_series", id: 550 });
  assert.deepEqual(decodeContentId(course), { kind: "course", id: 550 });

  assert.equal(decodeContentId(""), null);
  assert.equal(decodeContentId("abc!"), null);
  assert.equal(decodeContentId("550"), null);
});

test("slugify and slug-sqid parsing handle accents and legacy numeric IDs", () => {
  assert.equal(slugifyTitle("Clube da Luta: Edição Especial!"), "clube-da-luta-edicao-especial");
  const slugged = buildContentSlug("Perdido em Marte", "movie", 286217);
  const parsed = parseIdSegment(slugged);
  assert.ok(parsed);
  assert.equal(parsed.kind, "movie");
  assert.equal(parsed.id, 286217);
  assert.equal(parsed.slug, "perdido-em-marte");
  assert.equal(parsed.isLegacyNumeric, false);

  const legacy = parseIdSegment("1396");
  assert.ok(legacy);
  assert.equal(legacy.id, 1396);
  assert.equal(legacy.kind, null);
  assert.equal(legacy.isLegacyNumeric, true);

  assert.equal(parseIdSegment("-10"), null);
  assert.equal(parseIdSegment("0"), null);
  assert.equal(parseIdSegment("invalido!"), null);
});

test("parseAppRoute resolves semantic detail, watch, future, legacy, and invalid routes", () => {
  assert.deepEqual(parseAppRoute("/filmes"), { view: "catalog", filter: "movie", canonicalPath: "/filmes" });
  assert.deepEqual(parseAppRoute("/series"), { view: "catalog", filter: "tv", canonicalPath: "/series" });
  assert.deepEqual(parseAppRoute("/animes"), { view: "catalog", filter: "anime", canonicalPath: "/animes" });
  assert.deepEqual(parseAppRoute("/novidades"), { view: "news", canonicalPath: "/novidades" });

  const movieSqid = encodeContentId("movie", 550);
  const seriesSqid = encodeContentId("series", 1396);
  const animeSqid = encodeContentId("anime_series", 37854);
  const courseSqid = encodeContentId("course", 42);

  // Detail routes
  const mvDetail = parseAppRoute(`/filmes/clube-da-luta-${movieSqid}`);
  assert.equal(mvDetail.view, "detail");
  if (mvDetail.view === "detail") {
    assert.equal(mvDetail.kind, "movie");
    assert.equal(mvDetail.id, 550);
    assert.equal(mvDetail.implemented, true);
  }

  const tvDetail = parseAppRoute(`/series/breaking-bad-${seriesSqid}`);
  assert.equal(tvDetail.view, "detail");
  if (tvDetail.view === "detail") {
    assert.equal(tvDetail.kind, "series");
    assert.equal(tvDetail.id, 1396);
  }

  const anDetail = parseAppRoute(`/animes/one-piece-${animeSqid}`);
  assert.equal(anDetail.view, "detail");
  if (anDetail.view === "detail") {
    assert.equal(anDetail.kind, "anime_series");
    assert.equal(anDetail.id, 37854);
  }

  // Watch routes with seasons & episodes
  const watchTv = parseAppRoute(`/watch/series/${seriesSqid}`, "?season=2&episode=5");
  assert.equal(watchTv.view, "watch");
  if (watchTv.view === "watch") {
    assert.equal(watchTv.kind, "series");
    assert.equal(watchTv.id, 1396);
    assert.deepEqual(watchTv.unit, { mode: "episodic", season: 2, episode: 5 });
    assert.equal(
      buildApiStreamsPath(watchTv.kind, watchTv.id, watchTv.unit, { title: "Breaking Bad" }),
      `/api/content/series/${seriesSqid}/streams?season=2&episode=5&title=Breaking+Bad`,
    );
  }

  const watchAnime = parseAppRoute(`/watch/animes/${animeSqid}`, "?season=1&episode=12");
  assert.equal(watchAnime.view, "watch");
  if (watchAnime.view === "watch") {
    assert.equal(watchAnime.kind, "anime_series");
    assert.deepEqual(watchAnime.unit, { mode: "episodic", season: 1, episode: 12 });
    assert.equal(
      buildApiStreamsPath(watchAnime.kind, watchAnime.id, watchAnime.unit, { title: "One Piece" }),
      `/api/content/animes/${animeSqid}/streams?season=1&episode=12&anime=1&title=One+Piece`,
    );
  }

  // Future unimplemented routes parse cleanly without throwing
  const courseRoute = parseAppRoute(`/watch/cursos/${courseSqid}`, "?module=2&lesson=4");
  assert.equal(courseRoute.view, "watch");
  if (courseRoute.view === "watch") {
    assert.equal(courseRoute.kind, "course");
    assert.equal(courseRoute.implemented, false);
    assert.deepEqual(courseRoute.unit, { mode: "course", module: 2, lesson: 4 });
  }

  // Legacy route compatibility
  const legacyDetail = parseAppRoute("/title/tv/1396");
  assert.equal(legacyDetail.view, "detail");
  if (legacyDetail.view === "detail") {
    assert.equal(legacyDetail.kind, "series");
    assert.equal(legacyDetail.id, 1396);
    assert.equal(legacyDetail.legacy, true);
    assert.equal(legacyDetail.canonicalPath, `/series/${seriesSqid}`);
  }

  // Invalid / mismatched / non-existent routes return notfound safely
  assert.equal(parseAppRoute(`/filmes/${seriesSqid}`).view, "notfound");
  assert.equal(parseAppRoute("/filmes/invalid!!").view, "notfound");
  assert.equal(parseAppRoute("/filmes/0").view, "notfound");
  assert.equal(parseAppRoute(`/watch/series/${seriesSqid}`, "?season=1&episode=0").view, "notfound");
  assert.equal(parseAppRoute("/watch").view, "notfound");
  assert.equal(parseAppRoute("/rota-desconhecida/123").view, "notfound");
});

test("history transitions avoid duplicate entries and restore detail from watch", () => {
  const hist = createMockHistory("/");
  const movieSqid = encodeContentId("movie", 550);
  const detailPath = buildDetailPath("movie", 550, "Clube da Luta");
  const watchPath = buildWatchPath("movie", 550, { mode: "standalone" });

  // Catalog -> Detail
  assert.equal(
    commitHistoryPush(hist.port, historyStateForDetail("movie", 550, true), detailPath),
    true,
  );
  // Repeated click on same item does NOT create duplicate history entry
  assert.equal(
    commitHistoryPush(hist.port, historyStateForDetail("movie", 550, true), detailPath),
    false,
  );
  assert.equal(hist.entries.length, 2);

  // Detail -> Watch
  assert.equal(
    commitHistoryPush(
      hist.port,
      historyStateForWatch("movie", 550, { mode: "standalone" }, true),
      watchPath,
    ),
    true,
  );
  assert.equal(hist.entries.length, 3);
  assert.equal(hist.current().path, `/watch/filmes/${movieSqid}`);

  // Watch -> Detail (browser Back / Voltar button)
  const backToDetail = hist.back();
  assert.equal(backToDetail.path, detailPath);
  assert.equal(backToDetail.state?.playing, false);
  assert.equal(backToDetail.state?.view, "detail");

  // Detail -> Catalog (browser Back / Fechar)
  const backToHome = hist.back();
  assert.equal(backToHome.path, "/");
  assert.equal(backToHome.state?.view, "home");

  // Forward restores Detail then Watch
  assert.equal(hist.forward().path, detailPath);
  assert.equal(hist.forward().path, watchPath);
});

test("direct watch route on episodic series parses and builds canonical URLs", () => {
  const seriesSqid = encodeContentId("series", 1396);
  const direct = parseAppRoute(`/watch/series/${seriesSqid}`, "?season=3&episode=7");
  assert.equal(direct.view, "watch");
  if (direct.view !== "watch") return;
  assert.equal(direct.canonicalPath, `/watch/series/${seriesSqid}?season=3&episode=7`);
  assert.deepEqual(direct.unit, { mode: "episodic", season: 3, episode: 7 });
});
