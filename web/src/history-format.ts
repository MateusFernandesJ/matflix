import type { WatchEntry } from "./catalog";

export function historyEntryTitle(entry: WatchEntry): string {
  const unit =
    entry.season != null && entry.episode != null && entry.mediaType === "tv"
      ? `T${entry.season}:E${entry.episode}`
      : "";
  if (entry.episodeLabel && entry.episodeLabel !== unit) {
    return `${entry.title} · ${entry.episodeLabel}`;
  }
  return unit ? `${entry.title} · ${unit}` : entry.title;
}

export function historyDateLabel(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "Assistido recentemente";
  const current = new Date(now);
  const then = new Date(timestamp);
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const startOfThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const days = Math.max(0, Math.round((startOfToday - startOfThen) / 86_400_000));
  if (days === 0) return "Assistido hoje";
  if (days === 1) return "Assistido ontem";
  if (days < 7) return `Assistido há ${days} dias`;
  if (days < 14) return "Assistido na semana passada";
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return `Assistido há ${weeks} semanas`;
  }
  return `Assistido em ${then.toLocaleDateString("pt-BR")}`;
}

export function historyProgress(entry: WatchEntry): number {
  const stored = typeof entry.progress === "number" && Number.isFinite(entry.progress) ? entry.progress : 0;
  if (stored > 0) return Math.max(0, Math.min(1, stored));
  if (entry.durationSeconds && entry.durationSeconds > 0) {
    return Math.max(0, Math.min(1, (entry.positionSeconds ?? 0) / entry.durationSeconds));
  }
  return 0;
}
