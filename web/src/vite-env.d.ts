/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_API_KEY?: string;
  readonly VITE_TMDB_TOKEN?: string;
  readonly VITE_CACHE_ENABLED?: string;
  readonly VITE_CACHE_BASE_PATH?: string;
  readonly VITE_CACHE_LOOKUP_TIMEOUT_MS?: string;
  readonly VITE_CACHE_DEBUG?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
