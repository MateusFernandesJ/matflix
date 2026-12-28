export const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5] as const;
export const SEEK_STEP_SECONDS = 10;
export const VOLUME_STEP = 0.05;
export const BRIGHTNESS_MIN = 0.2;
export const BRIGHTNESS_MAX = 1.0;
export const BRIGHTNESS_DEFAULT = 1.0;
export const AUTO_HIDE_DELAY_MS = 3200;
export const PAUSE_OVERLAY_DELAY_MS = 5000;
export const UNLOCK_PROMPT_DELAY_MS = 3000;
export const GESTURE_DEADZONE_PX = 12;
export const GESTURE_EDGE_GUARD_PX = 28;
export const DOUBLE_TAP_WINDOW_MS = 280;
export const DOUBLE_TAP_DISTANCE_PX = 80;

export type PointerGestureKind = "pending" | "brightness" | "volume" | "ignore";
export type HorizontalZone = "left" | "center" | "right";
export type TouchHudKind = "brightness" | "volume";

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function clampBrightness(value: number): number {
  return clamp(value, BRIGHTNESS_MIN, BRIGHTNESS_MAX);
}

export function clampVolume(value: number): number {
  return clamp(value, 0, 1);
}

export function brightnessPercent(brightness: number): number {
  const ratio = (clampBrightness(brightness) - BRIGHTNESS_MIN) / (BRIGHTNESS_MAX - BRIGHTNESS_MIN);
  return Math.round(clamp(ratio, 0, 1) * 100);
}

export function brightnessFromRatio(ratio: number): number {
  return clampBrightness(BRIGHTNESS_MIN + clamp(ratio, 0, 1) * (BRIGHTNESS_MAX - BRIGHTNESS_MIN));
}

export function volumePercent(volume: number, muted: boolean): number {
  if (muted) return 0;
  return Math.round(clampVolume(volume) * 100);
}

export function speedPositionPercent(speed: number): number {
  const idx = PLAYBACK_SPEEDS.indexOf(speed as (typeof PLAYBACK_SPEEDS)[number]);
  if (idx <= 0) return 0;
  return (idx / (PLAYBACK_SPEEDS.length - 1)) * 100;
}

export function formatSpeedLabel(speed: number): string {
  return speed === 1 ? "1x Normal" : `${speed}x`;
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function zoneFromClientX(clientX: number, rectLeft: number, rectWidth: number): HorizontalZone {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return "center";
  const rel = (clientX - rectLeft) / rectWidth;
  if (rel < 0.4) return "left";
  if (rel > 0.6) return "right";
  return "center";
}

export function isInsideEdgeGuard(
  clientX: number,
  clientY: number,
  rectLeft: number,
  rectTop: number,
  rectWidth: number,
  rectHeight: number,
  guardPx: number = GESTURE_EDGE_GUARD_PX,
): boolean {
  if (rectWidth <= 0 || rectHeight <= 0) return false;
  const x = clientX - rectLeft;
  const y = clientY - rectTop;
  return x < guardPx || x > rectWidth - guardPx || y < guardPx || y > rectHeight - guardPx;
}

export function classifyPointerGesture(params: {
  dx: number;
  dy: number;
  startX: number;
  rectLeft: number;
  rectWidth: number;
  deadzonePx?: number;
}): PointerGestureKind {
  const deadzone = params.deadzonePx ?? GESTURE_DEADZONE_PX;
  const absX = Math.abs(params.dx);
  const absY = Math.abs(params.dy);
  if (absX < deadzone && absY < deadzone) return "pending";
  // Predominantly vertical drags adjust brightness (left half) or volume (right half).
  // Horizontal drags are ignored so scrubber & system back gestures never conflict.
  if (absY > absX * 1.25) {
    const relX = params.rectWidth > 0 ? (params.startX - params.rectLeft) / params.rectWidth : 0.5;
    return relX < 0.5 ? "brightness" : "volume";
  }
  return "ignore";
}

export function computeVerticalDragValue(params: {
  startValue: number;
  deltaY: number;
  height: number;
  min: number;
  max: number;
  sensitivity?: number;
}): number {
  const span = params.max - params.min;
  const usableHeight = Math.max(120, params.height * (params.sensitivity ?? 0.65));
  const deltaRatio = -params.deltaY / usableHeight;
  return clamp(params.startValue + deltaRatio * span, params.min, params.max);
}

export function isDoubleTapMatch(params: {
  now: number;
  lastTime: number;
  x: number;
  lastX: number;
  windowMs?: number;
  distancePx?: number;
}): boolean {
  const dt = params.now - params.lastTime;
  const dist = Math.abs(params.x - params.lastX);
  return (
    params.lastTime > 0 &&
    dt >= 0 &&
    dt <= (params.windowMs ?? DOUBLE_TAP_WINDOW_MS) &&
    dist <= (params.distancePx ?? DOUBLE_TAP_DISTANCE_PX)
  );
}

export function isPlayerBackKey(key: string, keyCode?: number): boolean {
  if (key === "Escape" || key === "BrowserBack" || key === "GoBack" || key === "Backspace") {
    return true;
  }
  // Tizen (10009) and webOS (461) hardware back buttons.
  return keyCode === 10009 || keyCode === 461;
}

export type BackAction = "close-panel" | "dismiss-paused" | "peek-unlock" | "close-player";

export function resolveBackAction(state: {
  hasOpenPanel: boolean;
  pausedOverlayVisible: boolean;
  locked: boolean;
}): BackAction {
  if (state.hasOpenPanel) return "close-panel";
  if (state.locked) return "peek-unlock";
  if (state.pausedOverlayVisible) return "dismiss-paused";
  return "close-player";
}
