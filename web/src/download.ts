import { mediaUrl, type Settings, type Stream } from "./api.ts";
import { isHlsStream } from "./cache-client.ts";

export type DownloadMode = "app" | "browser" | "unsupported";

export type DownloadResult = {
  mode: DownloadMode;
  message: string;
};

export type NativeDownloadStatus = "pending" | "running" | "paused" | "successful" | "failed";

export type NativeDownloadItem = {
  id: number;
  title: string;
  filename: string;
  status: NativeDownloadStatus;
  bytesDownloaded: number;
  totalBytes: number;
  progress: number;
  localUri: string;
};

type CapacitorBridge = {
  isNativePlatform?: () => boolean;
  nativePromise?: (
    plugin: string,
    method: string,
    options: Record<string, unknown>,
  ) => Promise<unknown>;
};

function nativeBridge(): CapacitorBridge | null {
  if (typeof window === "undefined") return null;
  const cap = (window as Window & { Capacitor?: CapacitorBridge }).Capacitor;
  if (!cap || typeof cap.nativePromise !== "function") return null;
  if (cap.isNativePlatform?.() !== true) return null;
  return cap;
}

/** True only inside the Capacitor app shell (Android/iOS), never on the web/PWA. */
export function isNativeApp(): boolean {
  return nativeBridge() !== null;
}

/** Progressive streams (/stream/{token} and /stream/ext/{token}) can be saved as one file; HLS cannot. */
export function isDownloadableStream(stream: Stream | null | undefined): stream is Stream {
  if (!stream || isHlsStream(stream)) return false;
  return /^\/stream\/(?!hls\/)[A-Za-z0-9_./-]+$/.test(stream.playback_url || "");
}

export function pickDownloadStream(streams: Stream[]): Stream | null {
  const candidates = streams.filter(isDownloadableStream);
  if (!candidates.length) return null;
  return (
    candidates.find((s) => /dub/i.test(s.title || "") || /dub/i.test(s.file_name || "")) ||
    candidates[0]
  );
}

export function sanitizeFileName(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop()?.trim() || "";
  let clean = Array.from(base)
    .filter((ch) => ch >= " " && !'"\\/:*?<>|;'.includes(ch))
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!clean) clean = fallback;
  if (!clean.includes(".")) clean += ".mp4";
  const chars = Array.from(clean);
  if (chars.length > 120) {
    const dot = clean.lastIndexOf(".");
    const ext = dot > 0 && clean.length - dot <= 9 ? clean.slice(dot) : "";
    clean = chars.slice(0, 120 - ext.length).join("").replace(/[.\s]+$/g, "") + ext;
  }
  return clean;
}

export function downloadFileName(title: string, stream: Stream): string {
  const fallback = `${title || "filme"}.mp4`;
  const raw = (stream.file_name || "").trim();
  const withExt = raw ? (/\.[A-Za-z0-9]{2,5}$/.test(raw) ? raw : `${raw}.mp4`) : fallback;
  return sanitizeFileName(withExt, fallback);
}

export function buildDownloadUrl(settings: Settings, stream: Stream, name: string): string {
  const base = mediaUrl(settings, stream.playback_url);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}download=1&name=${encodeURIComponent(name)}`;
}

function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

function isMissingPlugin(error: unknown): boolean {
  const text = safeMessage(error, "").toLowerCase();
  return /not implemented|not available|unknown plugin|plugin.*not/.test(text);
}

/**
 * Starts a movie download.
 * In the Capacitor app it hands off to the native DownloadManager (background,
 * resumable). On the web/PWA it uses a normal same-origin browser download.
 */
export async function startMovieDownload(
  settings: Settings,
  stream: Stream,
  title: string,
): Promise<DownloadResult> {
  if (!isDownloadableStream(stream)) {
    return { mode: "unsupported", message: "Esta fonte não permite download." };
  }
  const filename = downloadFileName(title, stream);
  const url = buildDownloadUrl(settings, stream, filename);
  const cap = nativeBridge();
  if (cap?.nativePromise) {
    try {
      const absolute = new URL(url, window.location.origin).href;
      await cap.nativePromise("MsDownload", "download", {
        url: absolute,
        filename,
        title: title || filename,
        mimeType: stream.mime_type || "video/mp4",
      });
      return { mode: "app", message: "Download iniciado em segundo plano." };
    } catch (error) {
      if (!isMissingPlugin(error)) {
        return {
          mode: "unsupported",
          message: safeMessage(error, "Não foi possível iniciar o download."),
        };
      }
      // Plugin ausente (build antigo do app): segue para o download do navegador.
    }
  }

  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return { mode: "browser", message: "Download iniciado. Acompanhe pelo navegador." };
}

function normalizeStatus(raw: unknown): NativeDownloadStatus {
  if (raw === "pending" || raw === "running" || raw === "paused" || raw === "successful" || raw === "failed") {
    return raw;
  }
  return "failed";
}

function normalizeDownload(raw: unknown): NativeDownloadItem | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const id = typeof data.id === "number" && Number.isFinite(data.id) ? data.id : null;
  if (id === null) return null;
  const bytesDownloaded =
    typeof data.bytesDownloaded === "number" && Number.isFinite(data.bytesDownloaded)
      ? Math.max(0, data.bytesDownloaded)
      : 0;
  const totalBytes =
    typeof data.totalBytes === "number" && Number.isFinite(data.totalBytes)
      ? Math.max(0, data.totalBytes)
      : 0;
  const computed = totalBytes > 0 ? Math.min(100, Math.round((bytesDownloaded / totalBytes) * 100)) : 0;
  const progress =
    typeof data.progress === "number" && Number.isFinite(data.progress)
      ? Math.max(0, Math.min(100, Math.round(data.progress)))
      : computed;
  return {
    id,
    title: typeof data.title === "string" && data.title.trim() ? data.title : "Filme",
    filename: typeof data.filename === "string" ? data.filename : "",
    status: normalizeStatus(data.status),
    bytesDownloaded,
    totalBytes,
    progress: normalizeStatus(data.status) === "successful" ? 100 : progress,
    localUri: typeof data.localUri === "string" ? data.localUri : "",
  };
}

export async function listNativeDownloads(): Promise<NativeDownloadItem[]> {
  const cap = nativeBridge();
  if (!cap?.nativePromise) return [];
  try {
    const raw = await cap.nativePromise("MsDownload", "list", {});
    const downloads =
      raw && typeof raw === "object" && Array.isArray((raw as { downloads?: unknown }).downloads)
        ? (raw as { downloads: unknown[] }).downloads
        : [];
    return downloads.map(normalizeDownload).filter((item): item is NativeDownloadItem => item !== null);
  } catch {
    return [];
  }
}

export async function removeNativeDownload(id: number): Promise<boolean> {
  const cap = nativeBridge();
  if (!cap?.nativePromise) return false;
  try {
    await cap.nativePromise("MsDownload", "remove", { id });
    return true;
  } catch {
    return false;
  }
}

export async function openNativeDownload(id: number): Promise<boolean> {
  const cap = nativeBridge();
  if (!cap?.nativePromise) return false;
  try {
    await cap.nativePromise("MsDownload", "open", { id });
    return true;
  } catch {
    return false;
  }
}
