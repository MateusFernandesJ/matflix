import { For, Match, Show, Switch, createMemo, createSignal, onMount } from "solid-js";
import {
  api,
  bytes,
  findImdbId,
  findTitles,
  normalizeAnimeStreams,
  originalTitleFor,
  titleFor,
  tmdbSeasonEpisodes,
  tmdbTvDetails,
  type AnimeStreamsPayload,
  type Episode,
  type Season,
  type Settings,
  type Stream,
  type TmdbItem,
  yearFor,
} from "./api";
import { isAnimeItem } from "./anime-logic";
import { Player } from "./player";

type HistoryItem = {
  title: string;
  mediaType: "movie" | "tv";
  id: number;
  at: number;
  anime?: boolean;
  originalTitle?: string;
};
const storageKey = "fenix-sps:settings";
const settingsVersionKey = "fenix-sps:settings-version";
const settingsVersion = import.meta.env.VITE_API_BASE || "default";
const historyKey = "fenix-sps:history";
const defaults: Settings = {
  apiBase: import.meta.env.VITE_API_BASE || "",
  apiKey: import.meta.env.VITE_API_KEY || "",
  tmdbToken: import.meta.env.VITE_TMDB_TOKEN || "",
};

function stored<T>(key: string, fallback: T): T { try { return JSON.parse(localStorage.getItem(key) || "") as T; } catch { return fallback; } }
function storedSettings(): Settings {
  // Reset saved settings when the build defaults change, so a stale URL
  // (e.g. an old tunnel) never overrides the connected default.
  if (localStorage.getItem(settingsVersionKey) !== settingsVersion) {
    localStorage.removeItem(storageKey);
    localStorage.setItem(settingsVersionKey, settingsVersion);
    return { ...defaults };
  }
  const saved = stored<Partial<Settings>>(storageKey, {});
  const merged = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof Settings)[]) {
    const value = saved[key];
    if (typeof value === "string" && value.trim()) merged[key] = value.trim();
  }
  return merged;
}
function queryString(value: string) { return value.trim(); }

export function App() {
  const [settings, setSettings] = createSignal<Settings>(storedSettings());
  const [query, setQuery] = createSignal("");
  const [results, setResults] = createSignal<TmdbItem[]>([]);
  const [history, setHistory] = createSignal<HistoryItem[]>(stored(historyKey, []));
  const [active, setActive] = createSignal<TmdbItem>();
  const [streams, setStreams] = createSignal<Stream[]>([]);
  const [seasons, setSeasons] = createSignal<Season[]>([]);
  const [episodes, setEpisodes] = createSignal<Episode[]>([]);
  const [season, setSeason] = createSignal<Season>();
  const [activeImdbId, setActiveImdbId] = createSignal<string>();
  const [player, setPlayer] = createSignal<Stream>();
  const [animeMeta, setAnimeMeta] = createSignal<{ malId: number | null; episodeCount: number | null } | null>(null);
  const [animeEpisode, setAnimeEpisode] = createSignal<number | null>(null);
  const [episodeNumber, setEpisodeNumber] = createSignal<number | null>(null);
  const [state, setState] = createSignal<"idle" | "loading" | "error">("idle");
  const [message, setMessage] = createSignal("Pronto para pesquisar.");
  const ready = createMemo(() => Boolean(settings().apiBase && settings().apiKey && settings().tmdbToken));
  const activeAnime = createMemo(() => {
    const item = active();
    return item ? isAnimeItem(item) : false;
  });

  const saveSettings = (next: Settings) => { setSettings(next); localStorage.setItem(storageKey, JSON.stringify(next)); localStorage.setItem(settingsVersionKey, settingsVersion); setMessage("Configurações salvas neste navegador."); };
  const addHistory = (item: TmdbItem) => {
    const row: HistoryItem = { title: titleFor(item), mediaType: item.media_type, id: item.id, at: Date.now(), anime: isAnimeItem(item), originalTitle: originalTitleFor(item) };
    const next = [row, ...history().filter((entry) => !(entry.id === row.id && entry.mediaType === row.mediaType))].slice(0, 12);
    setHistory(next); localStorage.setItem(historyKey, JSON.stringify(next));
  };
  const search = async (event?: Event) => {
    event?.preventDefault();
    if (!queryString(query())) return;
    setState("loading"); setMessage("Pesquisando títulos.");
    try { setResults(await findTitles(query(), settings().tmdbToken)); setMessage("Escolha um título disponível."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Pesquisa falhou."); setState("error"); return; }
    setState("idle");
  };
  const select = async (item: TmdbItem) => {
    setActive(item); setActiveImdbId(); setStreams([]); setSeasons([]); setEpisodes([]); setSeason(); setPlayer(); setAnimeMeta(null); setAnimeEpisode(null); setEpisodeNumber(null); addHistory(item); setState("loading");
    const titleQuery = originalTitleFor(item);
    try {
      const imdbPromise = findImdbId(item.media_type, item.id, settings().tmdbToken);
      if (item.media_type === "movie") {
        if (isAnimeItem(item)) {
          const data = await api<AnimeStreamsPayload>(settings(), `/api/anime/movies/${item.id}/streams?title=${encodeURIComponent(titleQuery)}`);
          const normalized = normalizeAnimeStreams(data);
          setStreams(normalized.streams); setAnimeMeta({ malId: normalized.malId, episodeCount: null }); setAnimeEpisode(1); setEpisodeNumber(1);
          setMessage(normalized.streams.length ? `Escolha arquivo (${normalized.providerUsed}).` : "Nenhum arquivo retornado.");
        } else {
          const imdb = await imdbPromise;
          setActiveImdbId(imdb);
          const query = imdb ? `?imdb_id=${encodeURIComponent(imdb)}` : "";
          const data = await api<{ streams: Stream[] }>(settings(), `/api/movies/${item.id}/streams${query}`);
          setStreams(data.streams); setMessage(data.streams.length ? "Escolha arquivo." : "Nenhum arquivo retornado.");
        }
      } else {
        if (isAnimeItem(item)) {
          const [meta, tv] = await Promise.all([
            api<{ mal_id?: number | null; episode_count?: number | null }>(settings(), `/api/anime/resolve?q=${encodeURIComponent(titleQuery)}&tmdb_id=${item.id}`).catch(() => null),
            tmdbTvDetails(item.id, settings().tmdbToken).catch(() => null),
          ]);
          const malId = meta?.mal_id ?? null;
          const episodeCount = meta?.episode_count ?? tv?.number_of_episodes ?? null;
          setAnimeMeta({ malId, episodeCount });
          let seasonList: Season[] = (tv?.seasons ?? [])
            .filter((entry) => entry.season_number > 0)
            .map((entry) => ({ id: entry.season_number, season_number: entry.season_number, title: entry.name || `Temporada ${entry.season_number}`, episode_count: entry.episode_count ?? 0 }));
          if (seasonList.length === 0) {
            const total = episodeCount && episodeCount > 0 ? Math.min(episodeCount, 1000) : 1;
            seasonList = [{ id: 1, season_number: 1, title: "Temporada 1", episode_count: total }];
          }
          setSeasons(seasonList); setMessage("Escolha temporada.");
        } else {
          const [data, imdb] = await Promise.all([
            api<{ seasons: Season[] }>(settings(), `/api/series/${item.id}/seasons`),
            imdbPromise,
          ]);
          setActiveImdbId(imdb);
          setSeasons(data.seasons); setMessage("Escolha temporada.");
        }
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : "Título indisponível."); setState("error"); return; }
    setState("idle");
  };
  const selectSeason = async (value: Season) => {
    setSeason(value); setEpisodes([]); setStreams([]); setAnimeEpisode(null); setEpisodeNumber(null); setState("loading");
    const item = active();
    try {
      if (item && isAnimeItem(item)) {
        const tvEpisodes = await tmdbSeasonEpisodes(item.id, value.season_number, settings().tmdbToken).catch(() => []);
        let list: Episode[] = tvEpisodes.map((entry) => ({ id: entry.episode_number, episode_number: entry.episode_number, title: entry.name || `Episódio ${entry.episode_number}` }));
        if (list.length === 0) {
          const fallbackCount = value.episode_count > 0 ? value.episode_count : (value.season_number === 1 ? (animeMeta()?.episodeCount ?? 0) : 0);
          const total = Math.min(fallbackCount, 1000);
          list = Array.from({ length: total }, (_, idx) => ({ id: idx + 1, episode_number: idx + 1, title: `Episódio ${idx + 1}` }));
        }
        if (list.length === 0) throw new Error("Episódios indisponíveis.");
        setEpisodes(list); setMessage("Escolha episódio.");
      } else {
        const data = await api<{ episodes: Episode[] }>(settings(), `/api/seasons/${value.id}/episodes`);
        setEpisodes(data.episodes); setMessage("Escolha episódio.");
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : "Episódios indisponíveis."); setState("error"); return; }
    setState("idle");
  };
  const selectEpisode = async (episode: Episode) => {
    const item = active(), selected = season(); if (!item || !selected) return;
    setState("loading");
    try {
      if (isAnimeItem(item)) {
        const titleQuery = originalTitleFor(item);
        const data = await api<AnimeStreamsPayload>(settings(), `/api/anime/series/${item.id}/streams/${selected.season_number}/${episode.episode_number}?title=${encodeURIComponent(titleQuery)}`);
        const normalized = normalizeAnimeStreams(data);
        setStreams(normalized.streams); setAnimeEpisode(episode.episode_number); setEpisodeNumber(episode.episode_number);
        if (normalized.malId) setAnimeMeta((prev) => ({ malId: normalized.malId, episodeCount: prev?.episodeCount ?? null }));
        setMessage(normalized.streams.length ? `Escolha arquivo (${normalized.providerUsed}).` : "Nenhum arquivo retornado.");
      } else {
        const imdb = activeImdbId();
        const query = imdb ? `?imdb_id=${encodeURIComponent(imdb)}` : "";
        const data = await api<{ streams: Stream[] }>(settings(), `/api/series/${item.id}/streams/${selected.season_number}/${episode.episode_number}${query}`);
        setStreams(data.streams); setEpisodeNumber(episode.episode_number); setMessage("Escolha arquivo na qualidade desejada.");
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : "Arquivos indisponíveis."); setState("error"); return; }
    setState("idle");
  };
  const replayHistory = (entry: HistoryItem) => select({
    id: entry.id,
    media_type: entry.mediaType,
    title: entry.mediaType === "movie" ? entry.title : undefined,
    name: entry.mediaType === "tv" ? entry.title : undefined,
    original_title: entry.mediaType === "movie" ? entry.originalTitle : undefined,
    original_name: entry.mediaType === "tv" ? entry.originalTitle : undefined,
    genre_ids: entry.anime ? [16] : undefined,
    original_language: entry.anime ? "ja" : undefined,
    overview: "",
  });

  onMount(() => { setMessage(ready() ? "Pronto para pesquisar." : "Configuração ausente. Abra Configuração."); });

  return <main>
    <header class="topbar container"><a class="wordmark" href="#top" aria-label="FenixPlayer SPS">Fenix<span>Player</span> <small>SPS</small></a><nav><a href="#history">Histórico</a><a href="#settings">Configuração</a></nav></header>
    <section id="top" class="hero container"><div><p>Biblioteca pessoal</p><h1>Reprodução sem perda.</h1><p class="lead">Busca, seleção e vídeo original em uma interface local.</p></div><form class="search" onSubmit={search}><label for="title-search">Pesquise título</label><div><input id="title-search" type="search" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} placeholder="Nome do filme ou série" autocomplete="off" /><button type="submit" class="button button--primary" disabled={!ready() || state() === "loading"}>Pesquisar</button></div></form></section>
    <section class="status-band"><div class="container"><p role="status">{message()}</p><Show when={state() === "loading"}><span>Carregando</span></Show></div></section>
    <Show when={player()}>{(stream) => <div class="container"><Player settings={settings()} stream={stream()} malId={animeMeta()?.malId ?? null} episode={animeEpisode()} cacheContext={{ mediaType: activeAnime() ? "anime" : active()?.media_type === "movie" ? "movie" : "series", id: active()?.id, season: active()?.media_type === "tv" ? season()?.season_number : undefined, episode: episodeNumber() ?? undefined }} onClose={() => setPlayer()} /></div>}</Show>
    <section class="workspace container">
      <div class="results"><h2>Resultados</h2><Show when={results().length} fallback={<p class="empty">Pesquise no TMDB. O SPS consulta disponibilidade no backend ao abrir um título.</p>}><ol><For each={results()}>{(item) => <li><button type="button" class="title-row" onClick={() => select(item)}><h3>{titleFor(item)}</h3><small>{isAnimeItem(item) ? "Anime" : item.media_type === "movie" ? "Filme" : "Série"}{yearFor(item) ? `, ${yearFor(item)}` : ""}</small><p>{item.overview || "Sinopse não disponível."}</p></button></li>}</For></ol></Show></div>
      <aside class="selection"><h2>{active() ? titleFor(active()!) : "Seleção"}</h2><Switch fallback={<p class="empty">Escolha um título para consultar arquivos.</p>}><Match when={active()?.media_type === "tv" && seasons().length}><div class="picker"><h3>Temporada</h3><For each={seasons()}>{(entry) => <button type="button" classList={{ "picker__item": true, "is-selected": season()?.id === entry.id }} onClick={() => selectSeason(entry)}>{entry.title || `Temporada ${entry.season_number}`}<small>{entry.episode_count} episódios</small></button>}</For></div></Match><Match when={episodes().length}><div class="picker"><h3>Episódio</h3><For each={episodes()}>{(entry) => <button type="button" class="picker__item" onClick={() => selectEpisode(entry)}>Episódio {entry.episode_number}<small>{entry.title || "Sem título"}</small></button>}</For></div></Match><Match when={streams().length}><div class="picker"><h3>Arquivos</h3><For each={streams()}>{(entry) => <button type="button" class="stream-row" onClick={() => setPlayer(entry)}><strong>{entry.quality || "Original"}</strong><span>{entry.title || entry.file_name}</span><small>{[entry.provider, entry.size_bytes > 0 ? bytes(entry.size_bytes) : null, entry.mime_type, entry.subtitles?.length ? `${entry.subtitles.length} legenda(s)` : null, activeAnime() && entry.skipTimes?.introEnd != null ? "abertura detectada" : null].filter(Boolean).join(" · ")}</small></button>}</For></div></Match></Switch></aside>
    </section>
    <section id="history" class="history container"><h2>Histórico local</h2><Show when={history().length} fallback={<p class="empty">Títulos abertos aparecem aqui neste navegador.</p>}><ol><For each={history()}>{(entry) => <li><button type="button" onClick={() => replayHistory(entry)}>{entry.title}<small>{entry.anime ? "Anime" : entry.mediaType === "movie" ? "Filme" : "Série"}</small></button></li>}</For></ol></Show></section>
    <SettingsPanel value={settings()} onSave={saveSettings} />
    <footer class="container"><p>FenixPlayer SPS. Dados de acesso ficam somente neste navegador.</p></footer>
  </main>;
}

function SettingsPanel(props: { value: Settings; onSave: (value: Settings) => void }) {
  const [form, setForm] = createSignal(props.value);
  const set = (key: keyof Settings, value: string) => setForm({ ...form(), [key]: value });
  return <section id="settings" class="settings"><div class="container"><h2>Configuração</h2><p>Preencha só se precisar trocar os valores padrão. As chaves de build ficam no pacote JavaScript do site.</p><form onSubmit={(event) => { event.preventDefault(); props.onSave(form()); }}><label>API Rust<input required type="url" value={form().apiBase} onInput={(event) => set("apiBase", event.currentTarget.value)} placeholder="https://api.seu-dominio" /></label><label>Chave Fenix<input required type="password" value={form().apiKey} onInput={(event) => set("apiKey", event.currentTarget.value)} autocomplete="off" /></label><label>Token TMDB<input required type="password" value={form().tmdbToken} onInput={(event) => set("tmdbToken", event.currentTarget.value)} autocomplete="off" /></label><button type="submit" class="button button--primary">Salvar neste navegador</button></form></div></section>;
}
