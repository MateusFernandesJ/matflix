/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_API_KEY?: string;
  readonly VITE_TMDB_TOKEN?: string;
  readonly VITE_FANART_KEY?: string;
  readonly VITE_OMDB_KEY?: string;
  readonly VITE_TVMAZE_KEY?: string;
  readonly VITE_VIDEO_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
