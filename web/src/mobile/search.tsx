import { For, Show } from "solid-js";
import type { UnifiedTitle } from "../catalog";
import { DownloadBubble, TabBar, Top10 } from "./nav";

export default function MobileSearch(props: {
  query: string;
  heading: string;
  results: UnifiedTitle[];
  loading: boolean;
  error: string;
  isTop10: (item: UnifiedTitle) => boolean;
  onQueryChange: (value: string) => void;
  onSubmit: () => void;
  onRetry: () => void;
  onOpenItem: (item: UnifiedTitle) => void;
  onPlay: (event: MouseEvent, item: UnifiedTitle) => void;
  onBack: () => void;
  onMine: () => void;
  onDownloads: () => void;
}) {
  return (
    <main class="m-page">
      <form class="m-search" role="search" onSubmit={(e) => { e.preventDefault(); (document.activeElement as HTMLElement)?.blur(); props.onSubmit(); }}>
        <button type="button" class="m-icon" aria-label="Voltar" onClick={() => props.onBack()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
        </button>
        <input type="search" value={props.query} placeholder="Buscar séries e filmes..." aria-label="Buscar no catálogo" enterkeyhint="search" autocomplete="off" onInput={(e) => props.onQueryChange(e.currentTarget.value)} />
        <DownloadBubble onOpen={() => props.onDownloads()} />
      </form>
      <h1 class="m-heading">{props.query.trim() ? props.heading : "Séries e filmes recomendados"}</h1>
      <Show when={props.error}>
        <p class="m-note" role="alert">{props.error} <button type="button" class="m-chip" onClick={() => props.onRetry()}>Tentar novamente</button></p>
      </Show>
      <Show when={!props.results.length && !props.error}>
        <p class="m-note" role="status">{props.loading ? "Buscando" : "Nenhum resultado. Tente outro nome."}</p>
      </Show>
      <ul class="m-list" aria-busy={props.loading}>
        <For each={props.results}>
          {(item) => (
            <li>
              <button type="button" class="m-item" onClick={() => props.onOpenItem(item)}>
                <span class="m-thumb">
                  <Show when={item.backdropUrl || item.posterUrl}>
                    {(src) => <img src={src().replace(/\/t\/p\/w(?:500|780|1280)\//, "/t/p/w342/")} alt="" loading="lazy" decoding="async" />}
                  </Show>
                  <Show when={props.isTop10(item)}><Top10 /></Show>
                </span>
                {item.title}
              </button>
              <button type="button" class="m-play" aria-label={`Assistir ${item.title}`} onClick={(e) => props.onPlay(e, item)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z" /></svg>
              </button>
            </li>
          )}
        </For>
      </ul>
      <TabBar active="search" onHome={() => props.onBack()} onSearch={() => window.scrollTo(0, 0)} onMine={() => props.onMine()} />
    </main>
  );
}
