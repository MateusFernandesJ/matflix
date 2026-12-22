import assert from "node:assert/strict";
import test from "node:test";

import {
  buildResumeStorageKey,
  computeExitClipPlan,
  continueStorageKey,
  myListStorageKey,
  requestCacheFill,
  selectPlaybackSource,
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
