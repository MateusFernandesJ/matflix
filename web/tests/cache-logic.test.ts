import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_SEGMENT_DURATION,
  normalizeAvailability,
  planFillWindow,
  planHybridPlayback,
  resolveHlsFragmentSource,
  type CacheAvailability,
} from "../src/cache-logic.ts";

const cachedSegments = [
  { index: 0, start: 0, end: 6, cached: true, url: "/api/cache/segment?i=0" },
  { index: 1, start: 6, end: 12, cached: true, url: "/api/cache/segment?i=1" },
  { index: 2, start: 12, end: 18, cached: false, url: null },
  { index: 3, start: 18, end: 24, cached: false, url: null },
];

const availability = (overrides: Partial<CacheAvailability> = {}): CacheAvailability => ({
  hit: true,
  segmentDuration: 6,
  duration: 24,
  hybridUrl: null,
  segments: cachedSegments,
  ...overrides,
});

test("cache miss plays origin and requests fill from the current segment", () => {
  const plan = planHybridPlayback(
    { hit: false, segmentDuration: 6, duration: 24, hybridUrl: null, segments: [] },
    { isHls: true, resumeTime: 13 },
  );
  assert.equal(plan.mode, "origin");
  if (plan.mode === "origin") {
    assert.equal(plan.reason, "miss");
    assert.equal(plan.fillFrom, 2);
    assert.equal(plan.fillSegmentDuration, 6);
  }
  assert.equal(plan.boundaryTime, null);

  const unavailable = planHybridPlayback(null, { isHls: false, resumeTime: 0 });
  assert.equal(unavailable.mode, "origin");
  if (unavailable.mode === "origin") assert.equal(unavailable.reason, "unavailable");
});

test("initial cached prefix hits and hands off to origin at the boundary", () => {
  const plan = planHybridPlayback(availability(), { isHls: true, resumeTime: 0 });
  assert.equal(plan.mode, "hls-fragments");
  if (plan.mode !== "hls-fragments") return;
  assert.equal(plan.anchor, 0);
  assert.equal(plan.boundaryTime, 12);
  assert.deepEqual(plan.cachedIndexes, [0, 1]);

  // Cached segments before the boundary resolve to cache; boundary and after use origin.
  assert.equal(resolveHlsFragmentSource(plan, 0)?.url, "/api/cache/segment?i=0");
  assert.equal(resolveHlsFragmentSource(plan, 5.5)?.url, "/api/cache/segment?i=0");
  assert.equal(resolveHlsFragmentSource(plan, 6)?.url, "/api/cache/segment?i=1");
  assert.equal(resolveHlsFragmentSource(plan, 12), null);
  assert.equal(resolveHlsFragmentSource(plan, 18), null);

  // After hit, fill starts at the origin handoff boundary.
  const fill = planFillWindow(plan.boundaryTime ?? 0, DEFAULT_SEGMENT_DURATION, 3);
  assert.equal(fill.fromSegment, 2);
  assert.deepEqual(fill.segments.map((s) => s.index), [2, 3, 4]);
});

test("resume inside a cached segment starts in cache and keeps currentTime", () => {
  const plan = planHybridPlayback(availability(), { isHls: true, resumeTime: 7.5 });
  assert.equal(plan.mode, "hls-fragments");
  assert.equal(plan.resumeTime, 7.5);
  assert.equal(plan.anchor, 7.5);
  if (plan.mode !== "hls-fragments") return;
  assert.deepEqual(plan.cachedIndexes, [1]);
  assert.equal(plan.boundaryTime, 12);
  // The fragment covering resumeTime is fetched from cache; the next one from origin.
  assert.equal(resolveHlsFragmentSource(plan, 6.2)?.url, "/api/cache/segment?i=1");
  assert.equal(resolveHlsFragmentSource(plan, 12), null);
});

test("resume in an uncached region falls back to origin at the saved time", () => {
  const plan = planHybridPlayback(availability(), { isHls: true, resumeTime: 20 });
  assert.equal(plan.mode, "origin");
  assert.equal(plan.resumeTime, 20);
  if (plan.mode === "origin") {
    assert.equal(plan.reason, "anchor-uncached");
    assert.equal(plan.fillFrom, 3);
  }
  const missing = planHybridPlayback(availability(), { isHls: true, resumeTime: 40 });
  assert.equal(missing.mode, "origin");
  if (missing.mode === "origin") assert.equal(missing.reason, "anchor-missing");
});

test("resume at a segment boundary uses the next cached segment", () => {
  const plan = planHybridPlayback(
    availability({
      segments: [
        { index: 0, start: 0, end: 6, cached: true, url: "/api/cache/segment?i=0" },
        { index: 1, start: 6, end: 12, cached: true, url: "/api/cache/segment?i=1" },
        { index: 2, start: 12, end: 18, cached: false, url: null },
      ],
    }),
    { isHls: true, resumeTime: 6 },
  );
  assert.equal(plan.mode, "hls-fragments");
  if (plan.mode !== "hls-fragments") return;
  assert.deepEqual(plan.cachedIndexes, [1]);
  assert.equal(plan.boundaryTime, 12);
});

test("cached segment without URL cannot hand off on HLS and falls back to origin", () => {
  const plan = planHybridPlayback(
    availability({
      segments: [
        { index: 0, start: 0, end: 6, cached: true, url: null },
        { index: 1, start: 6, end: 12, cached: false, url: null },
      ],
    }),
    { isHls: true, resumeTime: 0 },
  );
  assert.equal(plan.mode, "origin");
  if (plan.mode === "origin") assert.equal(plan.reason, "no-cache-url");
});

test("progressive streams use backend hybrid URL and fall back origin without it", () => {
  const hybrid = planHybridPlayback(
    availability({ hybridUrl: "/api/cache/hybrid?stream=abc" }),
    { isHls: false, resumeTime: 7.5 },
  );
  assert.equal(hybrid.mode, "hybrid-url");
  if (hybrid.mode === "hybrid-url") {
    assert.equal(hybrid.hybridUrl, "/api/cache/hybrid?stream=abc");
    assert.equal(hybrid.resumeTime, 7.5);
    assert.equal(hybrid.boundaryTime, 12);
    assert.deepEqual(hybrid.cachedIndexes, [1]);
  }

  const withoutHybrid = planHybridPlayback(availability(), { isHls: false, resumeTime: 0 });
  assert.equal(withoutHybrid.mode, "origin");
  if (withoutHybrid.mode === "origin") assert.equal(withoutHybrid.reason, "unsupported");
});

test("native HLS without MSE support falls back to origin for fragment strategy", () => {
  const plan = planHybridPlayback(availability(), {
    isHls: true,
    resumeTime: 0,
    allowHlsFragments: false,
  });
  assert.equal(plan.mode, "origin");
  if (plan.mode === "origin") assert.equal(plan.reason, "unsupported");
});

test("normalizeAvailability accepts segments and legacy ranges shapes", () => {
  const canonical = normalizeAvailability({
    hit: true,
    segmentDuration: 4,
    duration: 20,
    segments: [
      { startTime: 0, endTime: 4, url: "/cache/0" },
      { startTime: 4, endTime: 8, cached: false },
      { index: 2, start: 8, end: 12, cached: true, cacheUrl: "/cache/2" },
    ],
  });
  assert.equal(canonical.hit, true);
  assert.equal(canonical.segmentDuration, 4);
  assert.equal(canonical.segments.length, 3);
  assert.equal(canonical.segments[0].cached, true);
  assert.equal(canonical.segments[0].url, "/cache/0");
  assert.equal(canonical.segments[1].cached, false);
  assert.equal(canonical.segments[2].url, "/cache/2");

  const ranged = normalizeAvailability({
    cached_ranges: [{ startTime: 12, endTime: 18, url: "/cache/range" }],
    hybrid_url: "/api/cache/hybrid",
  });
  assert.equal(ranged.hit, true);
  assert.equal(ranged.hybridUrl, "/api/cache/hybrid");
  assert.deepEqual(ranged.segments.map((s) => [s.start, s.end, s.url]), [[12, 18, "/cache/range"]]);

  const indexedRanges = normalizeAvailability({
    ranges: [{ startIndex: 2, endIndex: 3 }],
  }, { segmentDuration: 6 });
  assert.equal(indexedRanges.segments.length, 2);
  assert.deepEqual(indexedRanges.segments.map((s) => [s.index, s.start, s.end]), [[2, 12, 18], [3, 18, 24]]);

  const explicitMiss = normalizeAvailability({ hit: false, segments: [{ start: 0, end: 6, url: "/x" }] });
  assert.equal(explicitMiss.hit, false);
  assert.equal(planHybridPlayback(explicitMiss, { isHls: true, resumeTime: 0 }).mode, "origin");

  assert.equal(normalizeAvailability(null).hit, false);
});

test("fill window plans the next segments asynchronously", () => {
  const fill = planFillWindow(13.2, 6, 3);
  assert.equal(fill.fromSegment, 2);
  assert.equal(fill.fromTime, 13.2);
  assert.equal(fill.endTime, 30);
  assert.deepEqual(fill.segments, [
    { index: 2, start: 12, end: 18 },
    { index: 3, start: 18, end: 24 },
    { index: 4, start: 24, end: 30 },
  ]);
  const clamped = planFillWindow(-4, 6, 999);
  assert.equal(clamped.fromSegment, 0);
  assert.equal(clamped.segments.length, 24);
  assert.equal(clamped.segments[0].start, 0);
});
