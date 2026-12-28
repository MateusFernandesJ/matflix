import { createSignal } from "solid-js";
import { isNativeApp, listNativeDownloads, type NativeDownloadItem } from "./download.ts";

const [items, setItems] = createSignal<NativeDownloadItem[]>([]);
let timer: number | undefined;
let watching = false;
let inFlight: Promise<void> | null = null;

const isActive = (item: NativeDownloadItem) =>
  item.status === "pending" || item.status === "running" || item.status === "paused";

/** Downloads reported by the native plugin (empty on the web/PWA). */
export const nativeDownloads = items;

/** First download currently in progress, if any. */
export const activeNativeDownload = () => items().find(isActive) ?? null;

function scheduleNext() {
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
  }
  if (!watching || !items().some(isActive)) return;
  timer = window.setTimeout(() => {
    timer = undefined;
    void refreshNativeDownloads();
  }, 1200);
}

/** Refreshes the shared download list. While something is in progress it keeps polling. */
export function refreshNativeDownloads(): Promise<void> {
  if (!isNativeApp()) {
    setItems([]);
    return Promise.resolve();
  }
  if (inFlight) return inFlight;
  inFlight = listNativeDownloads()
    .then((next) => {
      setItems(next);
      scheduleNext();
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Starts listening for native downloads (call once from the app root). Returns the cleanup. */
export function startDownloadWatcher(): () => void {
  if (!isNativeApp()) return () => {};
  watching = true;
  void refreshNativeDownloads();
  const onVisible = () => {
    if (document.visibilityState === "visible") void refreshNativeDownloads();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
  return () => {
    watching = false;
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
  };
}
