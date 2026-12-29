import assert from "node:assert/strict";
import test from "node:test";

import {
  buildResumeStorageKey,
  computeExitClipPlan,
  continueStorageKey,
  loadPreferredSource,
  myListStorageKey,
  preferredSourceStorageKey,
  requestCacheFill,
  savePreferredSource,
  selectPlaybackSource,
  selectPreferredStream,
  streamKeyFor,
} from "../src/cache-client.ts";
import type { Settings, Stream } from "../src/api.ts";

const SETTINGS: Settings = {
  apiBase: "/api/fenix",
  apiKey: "server",
  tmdbToken: "server",
  fanartKey: "server",
  omdbKey: "server",
  tvmazeKey: "server",
};

const makeStream = (overrides: Partial<Stream> = {}): Stream => ({
  token: "a".repeat(48),
  title: "Movie 1080p",
  description: "",
  quality: "FHD",
  mime_type: "video/mp4",
  size_bytes: 1_440_000_000,
  file_name: "movie.1080p.mp4",
  playback_url: "/stream/aaaa",
  cache_token: "b".repeat(48),
  cache_playback_url: "/api/cache/segment/" + "b".repeat(48),
  ...overrides,
});

test("localStorage keys isolate users, media, episodes and streams", () => {
  assert.notEqual(continueStorageKey("alice"), continueStorageKey("bob"));
  assert.notEqual(myListStorageKey("alice"), myListStorageKey("bob"));

  const kAlice = buildResumeStorageKey({
    user: "alice",
    mediaType: "movie",
    id: 550,
    season: 0,
    episode: 0,
    streamId: streamKeyFor(makeStream()),
  });
  const kBob = buildResumeStorageKey({
    user: "bob",
    mediaType: "movie",
    id: 550,
    season: 0,
    episode: 0,
    streamId: streamKeyFor(makeStream()),
  });
  const kAliceEp2 = buildResumeStorageKey({
    user: "alice",
    mediaType: "series",
    id: 550,
    season: 1,
    episode: 2,
    streamId: streamKeyFor(makeStream()),
  });
  const kAliceSd = buildResumeStorageKey({
    user: "alice",
    mediaType: "movie",
    id: 550,
    season: 0,
    episode: 0,
    streamId: streamKeyFor(makeStream({ quality: "SD", file_name: "movie.480p.mp4" })),
  });

  assert.notEqual(kAlice, kBob);
  assert.notEqual(kAlice, kAliceEp2);
  assert.notEqual(kAlice, kAliceSd);
  assert.ok(kAlice.includes(":u:alice:"));
  assert.ok(kBob.includes(":u:bob:"));
});

test("selectPlaybackSource uses cache_playback_url when cached and falls back to playback_url", () => {
  const stream = makeStream();
  const hit = selectPlaybackSource(SETTINGS, stream, {
    enabled: true,
    token: stream.cache_token!,
    media_kind: "movie",
    total_size: 1000,
    segment_bytes: 500,
    total_segments: 2,
    cached_segments: 1,
    cached_bytes: 500,
    fully_cached: false,
    segments: [0],
  });
  assert.equal(hit.mode, "cache");
  assert.equal(hit.url, `/api/fenix${stream.cache_playback_url}`);

  // Miss -> playback_url
  const miss = selectPlaybackSource(SETTINGS, stream, {
    enabled: true,
    token: stream.cache_token!,
    media_kind: "movie",
    total_size: 1000,
    segment_bytes: 500,
    total_segments: 2,
    cached_segments: 0,
    cached_bytes: 0,
    fully_cached: false,
    segments: [],
  });
  assert.equal(miss.mode, "origin");
  assert.equal(miss.url, `/api/fenix${stream.playback_url}`);

  // Cache failed -> fallback to playback_url
  const failed = selectPlaybackSource(
    SETTINGS,
    stream,
    {
      enabled: true,
      token: stream.cache_token!,
      media_kind: "movie",
      total_size: 1000,
      segment_bytes: 500,
      total_segments: 2,
      cached_segments: 1,
      cached_bytes: 500,
      fully_cached: false,
      segments: [0],
    },
    true,
  );
  assert.equal(failed.mode, "origin");
  assert.equal(failed.url, `/api/fenix${stream.playback_url}`);

  // HLS stream -> always uses playback_url (playlist proxy handles cached segments)
  const hls = selectPlaybackSource(
    SETTINGS,
    makeStream({
      is_hls: true,
      mime_type: "application/vnd.apple.mpegurl",
      playback_url: "/stream/hls/tok",
      cache_playback_url: undefined,
    }),
    null,
  );
  assert.equal(hls.mode, "origin");
  assert.equal(hls.url, "/api/fenix/stream/hls/tok");
});

test("computeExitClipPlan calculates 10-15s clip bytes from duration, total size and bitrate", () => {
  const plan = computeExitClipPlan(300, 7200, 1_440_000_000, 12);
  assert.ok(plan);
  assert.equal(plan.clipStartSeconds, 300);
  assert.equal(plan.clipEndSeconds, 312);
  assert.equal(plan.estimatedBitrateBps, 200_000);
  assert.equal(plan.byteStart, 60_000_000);
  assert.equal(plan.estimatedClipBytes, 2_400_000);
});

test("requestCacheFill sends exit position and duration payload", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
  }) as typeof fetch;

  try {
    const ok = await requestCacheFill(SETTINGS, makeStream(), {
      positionSeconds: 300,
      durationSeconds: 7200,
      clipDurationSeconds: 12,
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.startsWith("/api/fenix/api/cache/fill/"));
    assert.deepEqual(calls[0].body, {
      position_seconds: 300,
      duration_seconds: 7200,
      clip_duration_seconds: 12,
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("preferred source persists per user and reuses across episodes and titles with safe fallback", () => {
  const store = new Map<string, string>();
  const origLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; },
  } as Storage;

  try {
    const s1 = makeStream({ token: "1", provider: "Alpha", quality: "720p", kind: "dub", title: "DUB 720p", file_name: "ep1-alpha-720.mkv" });
    const s2 = makeStream({ token: "2", provider: "Beta", quality: "1080p", kind: "sub", title: "SUB 1080p", file_name: "ep1-beta-1080.mkv" });
    const s3 = makeStream({ token: "3", provider: "Alpha", quality: "1080p", kind: "dub", title: "DUB 1080p", file_name: "ep1-alpha-1080.mkv" });

    assert.equal(preferredSourceStorageKey("Alice"), "samflix:source:u:alice");
    assert.equal(loadPreferredSource("Alice"), null);

    // Selecting Beta 1080p SUB saves and persists across reloads.
    savePreferredSource("Alice", s2);
    const saved = loadPreferredSource("Alice");
    assert.ok(saved);
    assert.equal(saved.provider, "beta");
    assert.equal(saved.quality, "1080p");
    assert.equal(saved.audio, "sub");

    // Reopening the same episode picks exact s2.
    assert.equal(selectPreferredStream([s1, s2, s3], saved, streamKeyFor(s1)).token, "2");

    // Next episode (different file_name) reuses Beta 1080p SUB.
    const ep2Dub = makeStream({ token: "e2-1", provider: "Alpha", quality: "1080p", kind: "dub", title: "DUB 1080p", file_name: "ep2-alpha-1080.mkv" });
    const ep2Sub = makeStream({ token: "e2-2", provider: "Beta", quality: "1080p", kind: "sub", title: "SUB 1080p", file_name: "ep2-beta-1080.mkv" });
    assert.equal(selectPreferredStream([ep2Dub, ep2Sub], saved).token, "e2-2");

    // Another movie without Beta still falls back to 1080p/SUB or available alternative cleanly.
    const otherMovie720 = makeStream({ token: "m-1", provider: "Gamma", quality: "720p", kind: "dub", title: "DUB 720p", file_name: "movie-720.mkv" });
    const otherMovie1080 = makeStream({ token: "m-2", provider: "Gamma", quality: "1080p", kind: "dub", title: "DUB 1080p", file_name: "movie-1080.mkv" });
    assert.equal(selectPreferredStream([otherMovie720, otherMovie1080], saved).token, "m-2");
    assert.equal(selectPreferredStream([otherMovie720], saved).token, "m-1");

    // Updating the preference immediately overrides the previous choice.
    savePreferredSource("Alice", s1);
    assert.equal(selectPreferredStream([s1, s2, s3], loadPreferredSource("Alice")).token, "1");

    // Users remain isolated.
    assert.equal(loadPreferredSource("Bob"), null);
    assert.equal(selectPreferredStream([s2, s1], loadPreferredSource("Bob")).token, "1");
  } finally {
    (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage;
  }
});
