import { For, Show } from "solid-js";
import type { WatchEntry } from "../catalog";
import { historyDateLabel, historyEntryTitle, historyProgress } from "../history-format";
import { DownloadBubble, TabBar } from "./nav";

const Icon = (props: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={props.d} /></svg>;

export default function MobileHistory(props: {
  entries: WatchEntry[];
  onOpen: (entry: WatchEntry) => void;
  onRemove: (entry: WatchEntry) => void;
  onClear: () => void;
  onBack: () => void;
  onHome: () => void;
  onSearch: () => void;
  onMine: () => void;
  onDownloads: () => void;
}) {
  const percent = (entry: WatchEntry) => Math.round(historyProgress(entry) * 100);
  return (
    <main class="m-page m-history">
      <header class="m-head">
        <button type="button" class="m-icon" aria-label="Voltar" onClick={() => props.onBack()}>
          <Icon d="M15 5l-7 7 7 7" />
        </button>
        <h1>Histórico de reprodução</h1>
        <DownloadBubble onOpen={() => props.onDownloads()} />
      </header>

      <div class="m-history__bar">
        <p>Retome de onde parou ou remova itens do seu histórico recente.</p>
        <button type="button" class="m-chip m-history__clear" disabled={props.entries.length === 0} onClick={() => props.onClear()}>
          Limpar histórico
        </button>
      </div>

      <Show
        when={props.entries.length > 0}
        fallback={<p class="m-note" role="status">Seu histórico de reprodução está vazio.</p>}
      >
        <section class="m-history__list" aria-label="Episódios assistidos recentemente">
          <For each={props.entries}>
            {(entry) => (
              <article class="m-hist">
                <button
                  type="button"
                  class="m-hist__link"
                  aria-label={`Continuar ${historyEntryTitle(entry)}`}
                  onClick={() => props.onOpen(entry)}
                >
                  <span class="m-hist__thumb">
                    <Show when={entry.backdropUrl || entry.posterUrl}>
                      {(src) => <img src={src()} alt="" loading="lazy" decoding="async" />}
                    </Show>
                    <span
                      class="m-hist__progress"
                      role="progressbar"
                      aria-label={`Progresso de ${historyEntryTitle(entry)}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent(entry)}
                    >
                      <span class="m-hist__progress-fill" style={{ width: `${percent(entry)}%` }} />
                    </span>
                  </span>
                  <span class="m-hist__text">
                    <strong>{historyEntryTitle(entry)}</strong>
                    <small>{historyDateLabel(entry.at)}</small>
                  </span>
                </button>
                <button
                  type="button"
                  class="m-icon m-hist__remove"
                  aria-label={`Remover ${historyEntryTitle(entry)} do histórico`}
                  onClick={() => props.onRemove(entry)}
                >
                  <Icon d="M6 6l12 12M18 6L6 18" />
                </button>
              </article>
            )}
          </For>
        </section>
      </Show>

      <TabBar
        active="mylist"
        onHome={() => props.onHome()}
        onSearch={() => props.onSearch()}
        onMine={() => props.onMine()}
      />
    </main>
  );
}
