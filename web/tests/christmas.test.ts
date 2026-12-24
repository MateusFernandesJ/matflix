import assert from "node:assert/strict";
import test from "node:test";

import {
  CHRISTMAS_CURATED_MOVIES,
  isFamilyChristmasSafe,
  resolveAvailableChristmasIds,
} from "../src/christmas.ts";

test("CHRISTMAS_CURATED_MOVIES is a non-empty static list of unique positive TMDB IDs", () => {
  assert.ok(CHRISTMAS_CURATED_MOVIES.length >= 15);
  const ids = CHRISTMAS_CURATED_MOVIES.map((entry) => entry.tmdbId);
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of CHRISTMAS_CURATED_MOVIES) {
    assert.ok(Number.isInteger(entry.tmdbId) && entry.tmdbId > 0);
    assert.ok(entry.titlePt.trim().length > 0);
  }
});

test("isFamilyChristmasSafe rejects adult, horror, and thriller genres", () => {
  assert.equal(isFamilyChristmasSafe({ adult: true }), false);
  assert.equal(isFamilyChristmasSafe({ genreIds: [35, 27] }), false);
  assert.equal(isFamilyChristmasSafe({ genreIds: [18, 53] }), false);
  assert.equal(isFamilyChristmasSafe({ genres: ["Comédia", "Terror"] }), false);
  assert.equal(isFamilyChristmasSafe({ genres: ["Suspense"] }), false);
  assert.equal(isFamilyChristmasSafe({ adult: false, genreIds: [35, 10751, 16], genres: ["Animação", "Família", "Comédia"] }), true);
});

test("resolveAvailableChristmasIds filters out unavailable movies when catalog index is populated", async () => {
  const sample = CHRISTMAS_CURATED_MOVIES.slice(0, 5);
  const availableSet = new Set([sample[0].tmdbId, sample[2].tmdbId, sample[4].tmdbId]);

  const ids = await resolveAvailableChristmasIds(
    {
      fetchCatalogStats: async () => ({ movies: 1200, series: 300, updated_at: "2026-12-24" }),
      checkMovieAvailable: async (tmdbId) => availableSet.has(tmdbId),
    },
    sample,
  );

  assert.deepEqual(ids, [sample[0].tmdbId, sample[2].tmdbId, sample[4].tmdbId]);
});

test("resolveAvailableChristmasIds drops titles whose availability lookup throws when catalog is populated", async () => {
  const sample = CHRISTMAS_CURATED_MOVIES.slice(0, 3);

  const ids = await resolveAvailableChristmasIds(
    {
      fetchCatalogStats: async () => ({ movies: 500, series: 50 }),
      checkMovieAvailable: async (tmdbId) => {
        if (tmdbId === sample[1].tmdbId) throw new Error("network failure");
        return true;
      },
    },
    sample,
  );

  assert.deepEqual(ids, [sample[0].tmdbId, sample[2].tmdbId]);
});

test("resolveAvailableChristmasIds preserves curated list when catalog index is empty or unavailable", async () => {
  const sample = CHRISTMAS_CURATED_MOVIES.slice(0, 4);

  const emptyCatalogIds = await resolveAvailableChristmasIds(
    {
      fetchCatalogStats: async () => ({ movies: 0, series: 0 }),
      checkMovieAvailable: async () => false,
    },
    sample,
  );
  assert.deepEqual(emptyCatalogIds, sample.map((m) => m.tmdbId));

  const failedCatalogIds = await resolveAvailableChristmasIds(
    {
      fetchCatalogStats: async () => {
        throw new Error("503");
      },
      checkMovieAvailable: async () => false,
    },
    sample,
  );
  assert.deepEqual(failedCatalogIds, sample.map((m) => m.tmdbId));
});
