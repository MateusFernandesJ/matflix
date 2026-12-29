import assert from "node:assert/strict";
import test from "node:test";

import {
  appendMediaFragmentStart,
  effectiveCacheLookupTimeoutMs,
  planStreamTransition,
  playbackUnitKey,
  samePlaybackUnit,
  sanitizeResumeSeconds,
  shouldPlayBrandIntro,
  type PlaybackUnitIdentity,
} from "../src/playback-state.ts";

const ep1: PlaybackUnitIdentity = { mediaType: "series", id: 1396, season: 1, episode: 1 };
const ep2: PlaybackUnitIdentity = { mediaType: "series", id: 1396, season: 1, episode: 2 };
const ep3: PlaybackUnitIdentity = { mediaType: "series", id: 1396, season: 1, episode: 3 };

test("samePlaybackUnit distinguishes episodes and seasons accurately", () => {
  assert.equal(samePlaybackUnit(ep1, { ...ep1 }), true);
  assert.equal(samePlaybackUnit(ep1, ep2), false);
  assert.equal(samePlaybackUnit(ep1, { ...ep1, season: 2 }), false);
  assert.equal(samePlaybackUnit(null, ep1), false);
});

test("sanitizeResumeSeconds ignores very early or near-end positions", () => {
  assert.equal(sanitizeResumeSeconds(null, 1400), null);
  assert.equal(sanitizeResumeSeconds(3, 1400), null);
  assert.equal(sanitizeResumeSeconds(5, 1400), null);
  assert.equal(sanitizeResumeSeconds(120, 1400), 120);
  assert.equal(sanitizeResumeSeconds(1395, 1400), null);
  assert.equal(sanitizeResumeSeconds(1400, 1400), null);
});

test("autoplay next episode at end of episode 1 starts episode 2 from 00:00", () => {
  const plan = planStreamTransition({
    prevUnit: ep1,
    nextUnit: ep2,
    prevStreamIdentity: "tok1:/stream/tok1",
    nextStreamIdentity: "tok2:/stream/tok2",
    currentSeconds: 1400,
    startMode: "beginning",
    savedPositionSeconds: 1390,
  });

  assert.equal(plan.kind, "episode_change");
  assert.equal(plan.pendingResumeSeconds, null);
  assert.equal(plan.resetTimeToZero, true);
  assert.equal(plan.clearEndedState, true);
});

test("manual episode switch mid-playback starts selected episode from 00:00 even with old saved progress", () => {
  const plan = planStreamTransition({
    prevUnit: ep2,
    nextUnit: ep3,
    prevStreamIdentity: "tok2:/stream/tok2",
    nextStreamIdentity: "tok3:/stream/tok3",
    currentSeconds: 615,
    startMode: "beginning",
    savedPositionSeconds: 420,
  });

  assert.equal(plan.kind, "episode_change");
  assert.equal(plan.pendingResumeSeconds, null);
  assert.equal(plan.resetTimeToZero, true);
});

test("quality or audio switch on the same episode preserves current playback time", () => {
  const plan = planStreamTransition({
    prevUnit: ep2,
    nextUnit: ep2,
    prevStreamIdentity: "tok2-720:/stream/tok2-720",
    nextStreamIdentity: "tok2-1080:/stream/tok2-1080",
    currentSeconds: 482,
    startMode: "beginning",
    savedPositionSeconds: null,
  });

  assert.equal(plan.kind, "quality_switch");
  assert.equal(plan.pendingResumeSeconds, 482);
  assert.equal(plan.resetTimeToZero, false);
  assert.equal(plan.clearEndedState, false);
});

test("explicit resume of a previously watched episode restores saved timestamp", () => {
  const plan = planStreamTransition({
    prevUnit: null,
    nextUnit: ep2,
    prevStreamIdentity: "",
    nextStreamIdentity: "tok2:/stream/tok2",
    currentSeconds: 0,
    startMode: "resume",
    savedPositionSeconds: 315,
  });

  assert.equal(plan.kind, "initial");
  assert.equal(plan.pendingResumeSeconds, 315);
  assert.equal(plan.resetTimeToZero, false);
});

test("explicit new-episode selection from detail starts at 00:00", () => {
  const plan = planStreamTransition({
    prevUnit: null,
    nextUnit: ep2,
    prevStreamIdentity: "",
    nextStreamIdentity: "tok2:/stream/tok2",
    currentSeconds: 0,
    startMode: "beginning",
    savedPositionSeconds: 315,
  });

  assert.equal(plan.kind, "initial");
  assert.equal(plan.pendingResumeSeconds, null);
  assert.equal(plan.resetTimeToZero, true);
});

test("shouldPlayBrandIntro plays once per unit and skips quality or audio switches", () => {
  assert.equal(
    shouldPlayBrandIntro({ planKind: "initial", unit: ep1, lastIntroUnitKey: "" }),
    true,
  );
  assert.equal(
    shouldPlayBrandIntro({
      planKind: "initial",
      unit: ep1,
      lastIntroUnitKey: playbackUnitKey(ep1),
    }),
    false,
  );
  assert.equal(
    shouldPlayBrandIntro({
      planKind: "quality_switch",
      unit: ep1,
      lastIntroUnitKey: "",
    }),
    false,
  );
  assert.equal(
    shouldPlayBrandIntro({
      planKind: "episode_change",
      unit: ep2,
      lastIntroUnitKey: playbackUnitKey(ep1),
    }),
    true,
  );
  assert.equal(
    shouldPlayBrandIntro({
      planKind: "episode_change",
      unit: ep2,
      lastIntroUnitKey: playbackUnitKey(ep2),
    }),
    false,
  );
});

test("effectiveCacheLookupTimeoutMs caps slow cache checks during active intro", () => {
  assert.equal(effectiveCacheLookupTimeoutMs(1500, true), 600);
  assert.equal(effectiveCacheLookupTimeoutMs(400, true), 400);
  assert.equal(effectiveCacheLookupTimeoutMs(1500, false), 1500);
});

test("appendMediaFragmentStart targets progressive resume offsets safely", () => {
  assert.equal(appendMediaFragmentStart("/api/fenix/stream/tok1", 125.7), "/api/fenix/stream/tok1#t=125");
  assert.equal(appendMediaFragmentStart("/api/fenix/stream/tok1", 3), "/api/fenix/stream/tok1");
  assert.equal(appendMediaFragmentStart("/api/fenix/stream/tok1", null), "/api/fenix/stream/tok1");
  assert.equal(appendMediaFragmentStart("/api/fenix/stream/tok1#t=10", 120), "/api/fenix/stream/tok1#t=10");
  assert.equal(appendMediaFragmentStart("/api/fenix/stream/hls/tok1/master.m3u8", 120), "/api/fenix/stream/hls/tok1/master.m3u8");
});
