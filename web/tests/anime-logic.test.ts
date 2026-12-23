import assert from "node:assert/strict";
import test from "node:test";

import {
  audioKindOf,
  isAnimeItem,
  isHlsStream,
  normalizeAnimePayload,
  normalizeSkipTimes,
  shouldShowSkip,
  sortSubtitles,
  streamAudioLabel,
  subtitlePriority,
} from "../src/anime-logic.ts";

test("isAnimeItem detects Japanese animation only", () => {
  assert.equal(isAnimeItem({ genre_ids: [16, 28], original_language: "ja" }), true);
  assert.equal(isAnimeItem({ genre_ids: [16], original_language: "en" }), false);
  assert.equal(isAnimeItem({ genre_ids: [28], original_language: "ja" }), false);
  assert.equal(isAnimeItem({}), false);
});

test("sortSubtitles prioritizes pt-BR and marks the first track default", () => {
  const sorted = sortSubtitles([
    { url: "/en.vtt", lang: "en", label: "English", default: true },
    { url: "/es.vtt", lang: "es", label: "Español", default: false },
    { url: "/pt.vtt", lang: "pt-BR", label: "Português", default: false },
    { url: "/ptpt.vtt", lang: "pt-PT", label: "Português (Portugal)", default: false },
  ]);
  assert.deepEqual(sorted.map((track) => track.lang), ["pt-BR", "pt-PT", "es", "en"]);
  assert.equal(sorted[0].default, true);
  assert.equal(sorted.slice(1).every((track) => track.default === false), true);
  assert.equal(subtitlePriority("pt-BR"), 0);
});

test("normalizeSkipTimes accepts backend skipTimes and AniSkip op/ed", () => {
  assert.deepEqual(normalizeSkipTimes({ introStart: 1, introEnd: 102 }), {
    introStart: 1,
    introEnd: 102,
    outroStart: null,
    outroEnd: null,
    op: { startTime: 1, endTime: 102 },
    ed: null,
  });
  assert.deepEqual(normalizeSkipTimes({ op: { startTime: 12, endTime: 90 } }), {
    introStart: 12,
    introEnd: 90,
    outroStart: null,
    outroEnd: null,
    op: { startTime: 12, endTime: 90 },
    ed: null,
  });
  assert.equal(normalizeSkipTimes({ introStart: 10, introEnd: 5 }), null);
  assert.equal(normalizeSkipTimes(null), null);
});

test("shouldShowSkip only shows inside intro interval", () => {
  const skip = { introStart: 1, introEnd: 102 };
  assert.equal(shouldShowSkip(skip, 0), false);
  assert.equal(shouldShowSkip(skip, 1), true);
  assert.equal(shouldShowSkip(skip, 101), true);
  assert.equal(shouldShowSkip(skip, 102), false);
  assert.equal(shouldShowSkip(null, 10), false);
});

test("isHlsStream detects HLS mime, flag and proxy paths", () => {
  assert.equal(isHlsStream({ is_hls: true }), true);
  assert.equal(isHlsStream({ mime_type: "application/vnd.apple.mpegurl" }), true);
  assert.equal(isHlsStream({ playback_url: "/stream/hls/abcdef" }), true);
  assert.equal(isHlsStream({ playback_url: "https://cdn.example/master.m3u8?x=1" }), true);
  assert.equal(isHlsStream({ playback_url: "/stream/ext/abcdef" }), false);
});

test("normalizeAnimePayload merges top-level metadata into streams", () => {
  const payload = {
    providerUsed: "hianime",
    streamUrl: "/stream/hls/abcdef0123456789",
    type: "hls",
    malId: 20,
    subtitles: [
      { url: "/stream/vtt/en", lang: "en", label: "English", default: true },
      { url: "/stream/vtt/pt", lang: "pt-BR", label: "Português", default: false },
    ],
    skipTimes: { introStart: 1, introEnd: 102, outroStart: null, outroEnd: null },
    streams: [
      {
        token: "abcdef0123456789",
        title: "HiAnime",
        description: "HLS via HiAnime",
        quality: "HLS",
        mime_type: "application/vnd.apple.mpegurl",
        size_bytes: 0,
        file_name: "hianime.m3u8",
        playback_url: "/stream/hls/abcdef0123456789",
      },
    ],
  };
  const result = normalizeAnimePayload(payload);
  assert.equal(result.providerUsed, "hianime");
  assert.equal(result.malId, 20);
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].provider, "hianime");
  assert.equal(result.streams[0].is_hls, true);
  assert.equal(result.streams[0].subtitles?.[0].lang, "pt-BR");
  assert.equal(result.streams[0].subtitles?.[0].default, true);
  assert.equal(result.streams[0].skipTimes?.introEnd, 102);
  assert.equal(result.skipTimes?.introStart, 1);
});

test("normalizeAnimePayload synthesizes a stream from top-level streamUrl", () => {
  const result = normalizeAnimePayload({
    providerUsed: "allanime",
    streamUrl: "/stream/ext/0123456789abcdef",
    type: "mp4",
    skipTimes: { introStart: 5, introEnd: 60 },
    streams: [],
  });
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].playback_url, "/stream/ext/0123456789abcdef");
  assert.equal(result.streams[0].provider, "allanime");
  assert.equal(result.streams[0].is_hls, false);
  assert.equal(result.streams[0].skipTimes?.introEnd, 60);
});

test("audioKindOf prefers explicit kind and labels PT-BR dub", () => {
  assert.equal(audioKindOf({ audioKind: "dub", title: "Episode" }), "dub");
  assert.equal(audioKindOf({ kind: "sub", title: "Episode (DUB)" }), "sub");
  assert.equal(audioKindOf({ title: "Miruro (DUB) · Zoko" }), "dub");
  assert.equal(audioKindOf({ title: "HiAnime · ZokoAnime (SUB)" }), "sub");
  assert.equal(audioKindOf({ title: "Stream original" }), undefined);
  assert.equal(streamAudioLabel({ audioKind: "dub" }), "Dublado (PT-BR)");
  assert.equal(streamAudioLabel({ title: "Stream original" }), "Áudio original");
});

test("normalizeAnimePayload preserves audio kind", () => {
  const result = normalizeAnimePayload({
    streams: [
      {
        token: "a",
        title: "Anime (DUB)",
        description: "",
        quality: "HLS",
        mime_type: "application/vnd.apple.mpegurl",
        size_bytes: 0,
        file_name: "a.m3u8",
        playback_url: "/stream/hls/a",
        audioKind: "dub",
      },
    ],
  });
  assert.equal(result.streams[0].audioKind, "dub");
  assert.equal(result.streams[0].kind, "dub");
});
