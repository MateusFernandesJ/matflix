import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDownloadUrl,
  downloadFileName,
  isDownloadableStream,
  pickDownloadStream,
  sanitizeFileName,
} from "../src/download.ts";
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
  file_name: "Movie.2024.1080p.mp4",
  playback_url: `/stream/${"a".repeat(48)}`,
  ...overrides,
});

test("sanitizeFileName removes paths, unsafe characters and keeps extension", () => {
  assert.equal(sanitizeFileName("../../Meu: Filme?.mp4", "x.mp4"), "Meu Filme.mp4");
  assert.equal(sanitizeFileName("", "x.mp4"), "x.mp4");
  assert.equal(sanitizeFileName("sem_extensao", "x.mp4"), "sem_extensao.mp4");
  const long = sanitizeFileName(`${"a".repeat(300)}.mp4`, "x.mp4");
  assert.ok(long.length <= 120);
  assert.ok(long.endsWith(".mp4"));
});

test("downloadFileName prefers the stream file name and falls back to the title", () => {
  assert.equal(
    downloadFileName("Título", makeStream({ file_name: "Movie.2024.1080p.mkv" })),
    "Movie.2024.1080p.mkv",
  );
  assert.equal(downloadFileName("Meu Filme", makeStream({ file_name: "" })), "Meu Filme.mp4");
});

test("buildDownloadUrl adds download mode and encoded file name", () => {
  const stream = makeStream();
  const url = buildDownloadUrl(SETTINGS, stream, "Meu Filme.mp4");
  assert.equal(url, `/api/fenix${stream.playback_url}?download=1&name=Meu%20Filme.mp4`);
});

test("isDownloadableStream rejects HLS and pickDownloadStream prefers dubbed progressive", () => {
  const hls = makeStream({ playback_url: `/stream/hls/${"b".repeat(48)}`, mime_type: "application/vnd.apple.mpegurl" });
  const mp4 = makeStream({ playback_url: `/stream/ext/${"c".repeat(48)}`, title: "Original 1080p" });
  const dub = makeStream({ playback_url: `/stream/${"d".repeat(48)}`, title: "Dublado 1080p", file_name: "Movie.DUB.mp4" });

  assert.equal(isDownloadableStream(hls), false);
  assert.equal(isDownloadableStream({ ...mp4, playback_url: "https://example.com/movie.mp4" }), false);
  assert.equal(isDownloadableStream(mp4), true);
  assert.equal(pickDownloadStream([hls, mp4, dub]), dub);
  assert.equal(pickDownloadStream([hls]), null);
});
