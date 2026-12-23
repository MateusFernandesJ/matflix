export type SubtitleLike = { url: string; lang: string; label: string; default?: boolean };

export type SkipTimesLike = {
  introStart?: number | null;
  introEnd?: number | null;
  outroStart?: number | null;
  outroEnd?: number | null;
} | null | undefined;

export type SkipTimesInput = {
  introStart?: number | null;
  introEnd?: number | null;
  outroStart?: number | null;
  outroEnd?: number | null;
  op?: { startTime: number; endTime: number } | null;
  ed?: { startTime: number; endTime: number } | null;
} | null | undefined;

export type NormalizedSkipTimes = {
  introStart: number | null;
  introEnd: number | null;
  outroStart: number | null;
  outroEnd: number | null;
  op?: { startTime: number; endTime: number } | null;
  ed?: { startTime: number; endTime: number } | null;
};

export type StreamLike = {
  token: string;
  title: string;
  description: string;
  quality: string;
  mime_type: string;
  size_bytes: number;
  file_name: string;
  playback_url: string;
  provider?: string;
  kind?: "dub" | "sub" | string;
  is_hls?: boolean;
  subtitles?: SubtitleLike[];
  skipTimes?: SkipTimesLike;
};

export type AnimePayload<S extends StreamLike = StreamLike> = {
  streams?: S[];
  providerUsed?: string;
  streamUrl?: string | null;
  type?: string | null;
  subtitles?: SubtitleLike[];
  skipTimes?: SkipTimesInput;
  malId?: number | null;
};

export function subtitlePriority(lang: string): number {
  const value = (lang || "").trim().toLowerCase();
  if (value === "pt-br" || value === "pt_br" || value.startsWith("pt-br")) return 0;
  if (value === "pt-pt" || value.startsWith("pt-pt")) return 1;
  if (value === "pt" || value.startsWith("pt")) return 2;
  if (value === "es" || value.startsWith("es-")) return 3;
  if (value === "en" || value.startsWith("en-")) return 4;
  return 5;
}

export function sortSubtitles<T extends SubtitleLike>(tracks: T[]): T[] {
  return tracks
    .map((track, index) => ({ track, index }))
    .sort((a, b) => {
      const byPriority = subtitlePriority(a.track.lang) - subtitlePriority(b.track.lang);
      if (byPriority !== 0) return byPriority;
      const byLang = (a.track.lang || "").localeCompare(b.track.lang || "");
      if (byLang !== 0) return byLang;
      const byLabel = (a.track.label || "").localeCompare(b.track.label || "");
      if (byLabel !== 0) return byLabel;
      return a.index - b.index;
    })
    .map(({ track }, index) => ({ ...track, default: index === 0 }));
}

export function isAnimeItem(item: { genre_ids?: number[]; original_language?: string }): boolean {
  const language = (item.original_language || "").toLowerCase();
  return Boolean(item.genre_ids?.includes(16) && (language === "ja" || language === "jpn"));
}

export function isHlsStream(stream: {
  is_hls?: boolean;
  mime_type?: string;
  playback_url?: string;
  streamUrl?: string;
}): boolean {
  if (stream.is_hls) return true;
  if ((stream.mime_type || "").toLowerCase().includes("mpegurl")) return true;
  const candidates = [stream.playback_url || "", stream.streamUrl || ""];
  return candidates.some((url) => /\/stream\/hls\//.test(url) || /\.m3u8(\?|$)/i.test(url));
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function validInterval(start: number | null, end: number | null): [number | null, number | null] {
  if (start == null || end == null) return [null, null];
  if (start < 0 || end <= start) return [null, null];
  return [start, end];
}

export function normalizeSkipTimes(input: SkipTimesInput): NormalizedSkipTimes | null {
  if (!input) return null;
  let introStart = finiteOrNull(input.introStart);
  let introEnd = finiteOrNull(input.introEnd);
  if ((introStart == null || introEnd == null) && input.op) {
    introStart = finiteOrNull(input.op.startTime);
    introEnd = finiteOrNull(input.op.endTime);
  }
  let outroStart = finiteOrNull(input.outroStart);
  let outroEnd = finiteOrNull(input.outroEnd);
  if ((outroStart == null || outroEnd == null) && input.ed) {
    outroStart = finiteOrNull(input.ed.startTime);
    outroEnd = finiteOrNull(input.ed.endTime);
  }
  [introStart, introEnd] = validInterval(introStart, introEnd);
  [outroStart, outroEnd] = validInterval(outroStart, outroEnd);
  if (introStart == null && introEnd == null && outroStart == null && outroEnd == null) return null;
  return {
    introStart,
    introEnd,
    outroStart,
    outroEnd,
    op: introStart != null && introEnd != null ? { startTime: introStart, endTime: introEnd } : null,
    ed: outroStart != null && outroEnd != null ? { startTime: outroStart, endTime: outroEnd } : null,
  };
}

export function shouldShowSkip(skip: SkipTimesLike, current: number): boolean {
  if (!skip) return false;
  const start = finiteOrNull(skip.introStart);
  const end = finiteOrNull(skip.introEnd);
  if (start == null || end == null || end <= start) return false;
  return current >= start && current < end - 0.25;
}

export function normalizeAnimePayload<S extends StreamLike>(payload: AnimePayload<S>): {
  streams: S[];
  providerUsed: string;
  malId: number | null;
  skipTimes: NormalizedSkipTimes | null;
} {
  const firstStream = payload.streams?.[0];
  const providerUsed = (payload.providerUsed || firstStream?.provider || "external").trim() || "external";
  const topSubtitles = sortSubtitles(payload.subtitles ?? firstStream?.subtitles ?? []);
  const skipTimes = normalizeSkipTimes(payload.skipTimes ?? firstStream?.skipTimes);

  let streams = (payload.streams ?? []).map((stream) => {
    const mergedSubtitles = sortSubtitles(
      stream.subtitles && stream.subtitles.length ? stream.subtitles : topSubtitles,
    );
    const mergedSkip = normalizeSkipTimes(stream.skipTimes ?? payload.skipTimes) ?? skipTimes;
    return {
      ...stream,
      provider: stream.provider || providerUsed,
      is_hls: stream.is_hls ?? isHlsStream(stream),
      subtitles: mergedSubtitles,
      skipTimes: mergedSkip ?? undefined,
    } as S;
  });

  if (streams.length === 0 && payload.streamUrl) {
    const isHls = payload.type === "hls" || isHlsStream({ playback_url: payload.streamUrl });
    streams = [
      {
        token: "",
        title: `Anime · ${providerUsed}`,
        description: "Stream normalizado",
        quality: isHls ? "HLS" : "MP4",
        mime_type: isHls ? "application/vnd.apple.mpegurl" : "video/mp4",
        size_bytes: 0,
        file_name: `anime.${isHls ? "m3u8" : "mp4"}`,
        playback_url: payload.streamUrl,
        provider: providerUsed,
        is_hls: isHls,
        subtitles: topSubtitles,
        skipTimes: skipTimes ?? undefined,
      } as unknown as S,
    ];
  }

  return { streams, providerUsed, malId: payload.malId ?? null, skipTimes };
}
