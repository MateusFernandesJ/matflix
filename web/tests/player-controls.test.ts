import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  PLAYBACK_SPEEDS,
  brightnessFromRatio,
  brightnessPercent,
  clampBrightness,
  clampVolume,
  classifyPointerGesture,
  computeVerticalDragValue,
  formatClock,
  formatSpeedLabel,
  isDoubleTapMatch,
  isInsideEdgeGuard,
  isPlayerBackKey,
  resolveBackAction,
  speedPositionPercent,
  volumePercent,
  zoneFromClientX,
} from "../src/player-controls.ts";

test("clamps brightness and volume within safe playback bounds", () => {
  assert.equal(clampBrightness(0), BRIGHTNESS_MIN);
  assert.equal(clampBrightness(1.4), BRIGHTNESS_MAX);
  assert.equal(clampBrightness(0.6), 0.6);
  assert.equal(brightnessPercent(0.2), 0);
  assert.equal(brightnessPercent(0.6), 50);
  assert.equal(brightnessPercent(1.0), 100);
  assert.equal(brightnessFromRatio(0), BRIGHTNESS_MIN);
  assert.equal(brightnessFromRatio(1), BRIGHTNESS_MAX);

  assert.equal(clampVolume(-0.2), 0);
  assert.equal(clampVolume(1.5), 1);
  assert.equal(volumePercent(0.8, true), 0);
  assert.equal(volumePercent(0.75, false), 75);
});

test("maps playback speeds to stepper positions and labels", () => {
  assert.deepEqual(PLAYBACK_SPEEDS, [0.5, 0.75, 1, 1.25, 1.5]);
  assert.equal(speedPositionPercent(0.5), 0);
  assert.equal(speedPositionPercent(0.75), 25);
  assert.equal(speedPositionPercent(1), 50);
  assert.equal(speedPositionPercent(1.25), 75);
  assert.equal(speedPositionPercent(1.5), 100);
  assert.equal(formatSpeedLabel(1), "1x Normal");
  assert.equal(formatSpeedLabel(1.25), "1.25x");
});

test("formats player clock for minutes and hours", () => {
  assert.equal(formatClock(-5), "00:00");
  assert.equal(formatClock(NaN), "00:00");
  assert.equal(formatClock(65), "01:05");
  assert.equal(formatClock(3723), "1:02:03");
});

test("classifies touch drag gestures without conflicting with horizontal seeks", () => {
  assert.equal(
    classifyPointerGesture({ dx: 4, dy: 8, startX: 100, rectLeft: 0, rectWidth: 800 }),
    "pending",
  );
  assert.equal(
    classifyPointerGesture({ dx: 4, dy: -40, startX: 120, rectLeft: 0, rectWidth: 800 }),
    "brightness",
  );
  assert.equal(
    classifyPointerGesture({ dx: -6, dy: 42, startX: 640, rectLeft: 0, rectWidth: 800 }),
    "volume",
  );
  assert.equal(
    classifyPointerGesture({ dx: 45, dy: 12, startX: 200, rectLeft: 0, rectWidth: 800 }),
    "ignore",
  );
  assert.equal(
    classifyPointerGesture({ dx: 20, dy: 20, startX: 200, rectLeft: 0, rectWidth: 800 }),
    "ignore",
  );
});

test("protects screen edges and computes vertical drag deltas", () => {
  assert.equal(isInsideEdgeGuard(10, 200, 0, 0, 800, 400), true);
  assert.equal(isInsideEdgeGuard(790, 200, 0, 0, 800, 400), true);
  assert.equal(isInsideEdgeGuard(400, 12, 0, 0, 800, 400), true);
  assert.equal(isInsideEdgeGuard(400, 390, 0, 0, 800, 400), true);
  assert.equal(isInsideEdgeGuard(200, 200, 0, 0, 800, 400), false);

  const up = computeVerticalDragValue({ startValue: 0.5, deltaY: -130, height: 400, min: 0, max: 1 });
  assert.equal(up, 1);
  const down = computeVerticalDragValue({ startValue: 0.5, deltaY: 200, height: 400, min: 0.2, max: 1 });
  assert.equal(down, 0.2);
});

test("identifies double-tap seek zones and back key precedence", () => {
  assert.equal(zoneFromClientX(100, 0, 1000), "left");
  assert.equal(zoneFromClientX(500, 0, 1000), "center");
  assert.equal(zoneFromClientX(850, 0, 1000), "right");

  assert.equal(
    isDoubleTapMatch({ now: 1200, lastTime: 1000, x: 140, lastX: 120 }),
    true,
  );
  assert.equal(
    isDoubleTapMatch({ now: 1500, lastTime: 1000, x: 140, lastX: 120 }),
    false,
  );
  assert.equal(
    isDoubleTapMatch({ now: 1200, lastTime: 1000, x: 350, lastX: 120 }),
    false,
  );

  assert.equal(isPlayerBackKey("Escape"), true);
  assert.equal(isPlayerBackKey("BrowserBack"), true);
  assert.equal(isPlayerBackKey("Unidentified", 10009), true);
  assert.equal(isPlayerBackKey("Unidentified", 461), true);
  assert.equal(isPlayerBackKey("Enter"), false);

  assert.equal(resolveBackAction({ hasOpenPanel: true, pausedOverlayVisible: true, locked: false }), "close-panel");
  assert.equal(resolveBackAction({ hasOpenPanel: false, pausedOverlayVisible: false, locked: true }), "peek-unlock");
  assert.equal(resolveBackAction({ hasOpenPanel: false, pausedOverlayVisible: true, locked: false }), "dismiss-paused");
  assert.equal(resolveBackAction({ hasOpenPanel: false, pausedOverlayVisible: false, locked: false }), "close-player");
});
