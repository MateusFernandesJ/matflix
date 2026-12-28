type IconProps = { size?: number; class?: string };

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  "aria-hidden": "true" as const,
  style: { "flex-shrink": "0", display: "inline-block" },
});

export function SearchIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

export function PlayIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="currentColor">
      <path d="M8 5.5v13l11-6.5L8 5.5Z" />
    </svg>
  );
}

export function PauseIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="currentColor">
      <rect x="6.5" y="5" width="4" height="14" rx="1" />
      <rect x="13.5" y="5" width="4" height="14" rx="1" />
    </svg>
  );
}

export function Replay10Icon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 5V2L7.5 6 12 10V7a6 6 0 1 1-5.6 8" />
      <text x="12" y="16.2" text-anchor="middle" fill="currentColor" stroke="none" font-size="7.2" font-weight="700" font-family="Inter, sans-serif">10</text>
    </svg>
  );
}

export function Forward10Icon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 5V2l4.5 4L12 10V7a6 6 0 1 0 5.6 8" />
      <text x="12" y="16.2" text-anchor="middle" fill="currentColor" stroke="none" font-size="7.2" font-weight="700" font-family="Inter, sans-serif">10</text>
    </svg>
  );
}

export function VolumeUpIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M11 5 6 9H3v6h3l5 4V5Z" fill="currentColor" stroke="none" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
      <path d="M18.5 5.5a9 9 0 0 1 0 13" />
    </svg>
  );
}

export function VolumeOffIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M11 5 6 9H3v6h3l5 4V5Z" fill="currentColor" stroke="none" />
      <path d="m16 9 5 6M21 9l-5 6" />
    </svg>
  );
}

export function SkipNextIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="currentColor">
      <path d="M6 6v12l8.5-6L6 6Zm10 0h2.5v12H16V6Z" />
    </svg>
  );
}

export function EpisodesIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="6" y="4" width="15" height="12" rx="2" />
      <path d="M3 8v10a2 2 0 0 0 2 2h12" />
      <path d="m11.5 8 4 2-4 2V8Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function SubtitlesIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
      <path d="M7 11h4M13 11h4M7 15h6M15 15h2" />
    </svg>
  );
}

export function SpeedIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4.5 16.5a9 9 0 1 1 15 0" />
      <path d="m12 13 4-4" />
      <circle cx="12" cy="13.5" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LayersIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 16 9 5 9-5" />
    </svg>
  );
}

export function AspectRatioIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2.5" y="5" width="19" height="14" rx="2" />
      <path d="M7 11.5V9h2.5M17 12.5V15h-2.5" />
    </svg>
  );
}

export function FullscreenIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </svg>
  );
}

export function FullscreenExitIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
    </svg>
  );
}

export function RetryIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

export function InfoIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 16v-4.5M12 8h.01" />
    </svg>
  );
}

export function ArrowBackIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M19 12H5M12 19l-7-7 7-7" />
    </svg>
  );
}

export function ChevronLeftIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

export function ChevronRightIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

export function ChevronDownIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function SnowflakeIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93 4.93 19.07" />
      <path d="m9.5 4.5 2.5 2 2.5-2M9.5 19.5l2.5-2 2.5 2M4.5 9.5l2 2.5-2 2.5M19.5 9.5l-2 2.5 2 2.5" />
    </svg>
  );
}

export function DropDownIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="currentColor">
      <path d="m7 10 5 5 5-5H7Z" />
    </svg>
  );
}

export function SettingsIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51H21a2 2 0 1 1 0 4h-.09c-.66.08-1.26.47-1.51 1Z" />
    </svg>
  );
}

export function StarIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="currentColor">
      <path d="m12 2.5 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9L12 2.5Z" />
    </svg>
  );
}

export function CalendarIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="4" width="18" height="17" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}

export function TvIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M8 22h8M12 19v3" />
    </svg>
  );
}

export function FilmIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M7 3v18M17 3v18M3 8h4M3 12h18M3 16h4M17 8h4M17 16h4" />
    </svg>
  );
}

export function ClockIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 7v5l3.5 2" />
    </svg>
  );
}

export function PlusIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="m5 12 4.5 4.5L19 7" />
    </svg>
  );
}

export function DownloadIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3v12M7.5 10.5 12 15l4.5-4.5" />
      <path d="M4 20h16" />
    </svg>
  );
}

export function ThumbsUpIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="currentColor">
      <path d="M10.5 2A1.5 1.5 0 0 0 9 3.5v4.213l-1.94 3.105a1 1 0 0 1-.574.432l-2.035.581A2 2 0 0 0 3 13.754v4.793c0 1.078.874 1.953 1.953 1.953.917 0 1.828.148 2.698.438l1.493.498a11 11 0 0 0 3.479.564H16.5a3.5 3.5 0 0 0 3.467-3.017 3.5 3.5 0 0 0 1.028-2.671c.32-.529.505-1.15.505-1.812s-.185-1.283-.505-1.812Q21 12.595 21 12.5A3.5 3.5 0 0 0 17.5 9h-1.566c.041-.325.066-.66.066-1 0-1.011-.221-2.194-.446-3.148C15.14 3.097 13.543 2 11.838 2z" />
    </svg>
  );
}

/* Material Symbols Outlined: explore, trending_up, arrow_forward, history */
export function ExploreIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="currentColor">
      <path d="M12 10.9a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2ZM12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm2.19 12.19L6 18l3.81-8.19L18 6l-3.81 8.19Z" />
    </svg>
  );
}

export function TrendingUpIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="currentColor">
      <path d="m16 6 2.29 2.29-4.88 4.88-4-4L2 16.59 3.41 18l6-6 4 4 6.3-6.29L22 12V6h-6Z" />
    </svg>
  );
}

export function ArrowForwardIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 24)} class={p.class} fill="currentColor">
      <path d="m12 4-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8-8-8Z" />
    </svg>
  );
}

export function HistoryIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="currentColor">
      <path d="M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6a7 7 0 1 1 7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.95 8.95 0 0 0 13 21a9 9 0 0 0 0-18Zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12Z" />
    </svg>
  );
}

export function CloseIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function EyeIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M2.2 12s3.4-6.5 9.8-6.5S21.8 12 21.8 12s-3.4 6.5-9.8 6.5S2.2 12 2.2 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

export function EyeOffIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 20)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 3 21 21" />
      <path d="M10.6 5.6A10.7 10.7 0 0 1 12 5.5c6.4 0 9.8 6.5 9.8 6.5a18.2 18.2 0 0 1-3.2 4.1" />
      <path d="M6.4 6.8A18.3 18.3 0 0 0 2.2 12s3.4 6.5 9.8 6.5a10 10 0 0 0 3.7-.7" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </svg>
  );
}

export function LogoutIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 18)} class={p.class} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </svg>
  );
}

export function SpaceBarIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 10v4h16v-4" />
    </svg>
  );
}

export function BackspaceIcon(p: IconProps) {
  return (
    <svg {...base(p.size ?? 22)} class={p.class} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-7-7z" />
      <path d="m11 9 6 6M17 9l-6 6" />
    </svg>
  );
}
