import { For, Show, createSignal, onMount, type JSX } from "solid-js";
import type { UnifiedTitle } from "../catalog";
import {
  isNativeApp,
  openNativeDownload,
  removeNativeDownload,
  type NativeDownloadItem,
} from "../download";
import { nativeDownloads, refreshNativeDownloads } from "../download-store";
import { DownloadBubble, TabBar } from "./nav";
import { installApp, isInstalled } from "./pwa";

type Vote = "no" | "like" | "love";
const VOTES: [Vote, string, string][] = [
  ["no", "Não é para mim", "M7 13V4h10l3 9h-6l1 6-2 2-5-8zM3 4h4v9H3z"],
  ["like", "Gostei", "M7 11v9h10l3-9h-6l1-6-2-2-5 8zM3 11h4v9H3z"],
  ["love", "Amei!", "M12 20S3 15 3 8.500C3 4 9 3 12 7c3-4 9-3 9 1.500C21 15 12 20 12 20z"],
];

const Icon = (props: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={props.d} /></svg>;

/** Folha inferior com <dialog> nativo: foco preso e Esc sem código extra. */
export function Sheet(props: { label: string; onClose: () => void; children: JSX.Element }) {
  let el!: HTMLDialogElement;
  onMount(() => el.showModal());
  return (
    <dialog ref={el} class="m-sheet" aria-label={props.label} onClose={() => props.onClose()} onClick={(e) => e.target === el && el.close()}>
      <div class="m-sheet__body">
        <button type="button" class="m-icon m-sheet__close" aria-label="Fechar" onClick={() => el.close()}>
          <Icon d="M6 6l12 12M18 6L6 18" />
        </button>
        {props.children}
      </div>
    </dialog>
  );
}

export default function MobileMine(props: {
  name: string;
  userKey: string;
  isAdmin: boolean;
  continuing: UnifiedTitle[];
  list: UnifiedTitle[];
  isInList: (item: UnifiedTitle) => boolean;
  onToggleList: (item: UnifiedTitle) => void;
  onRemove: (item: UnifiedTitle) => void;
  onPlay: (event: MouseEvent, item: UnifiedTitle) => void;
  onOpenItem: (item: UnifiedTitle) => void;
  onHome: () => void;
  onSearch: () => void;
  onNews: () => void;
  onAccount: () => void;
  onHistory: () => void;
  onAdmin: () => void;
  onDownloads: () => void;
  onLogout: () => void;
}) {
  const [menu, setMenu] = createSignal(false);
  const [picked, setPicked] = createSignal<UnifiedTitle | null>(null);
  const [all, setAll] = createSignal(false);
  const [help, setHelp] = createSignal("");
  const [downloadsMessage, setDownloadsMessage] = createSignal("");
  const downloads = nativeDownloads;

  onMount(() => {
    if (isNativeApp()) void refreshNativeDownloads();
  });
  const downloadStatusLabel = (item: NativeDownloadItem) => {
    if (item.status === "successful") return "Concluído";
    if (item.status === "failed") return "Falhou";
    if (item.status === "paused") return `Pausado · ${item.progress}%`;
    if (item.status === "pending") return "Aguardando…";
    return `Baixando · ${item.progress}%`;
  };
  const sizeText = (bytes: number) =>
    bytes >= 1073741824
      ? `${(bytes / 1073741824).toFixed(2)} GB`
      : `${Math.max(0, Math.round(bytes / 1048576))} MB`;
  const openDownload = async (id: number) => {
    setDownloadsMessage("");
    if (!(await openNativeDownload(id))) setDownloadsMessage("Não foi possível abrir o arquivo.");
  };
  const removeDownload = async (id: number) => {
    setDownloadsMessage("");
    await removeNativeDownload(id);
    await refreshNativeDownloads();
  };

  // Avaliações ficam só neste aparelho: o backend ainda não as recebe.
  const storageKey = () => `msflix:votes:${props.userKey}`;
  const read = (): Record<string, Vote> => {
    try {
      return JSON.parse(localStorage.getItem(storageKey()) || "{}");
    } catch {
      return {};
    }
  };
  const [votes, setVotes] = createSignal(read());
  const keyOf = (item: UnifiedTitle) => `${item.mediaType}:${item.id}`;
  const vote = (item: UnifiedTitle, value: Vote) => {
    const next = { ...votes() };
    if (next[keyOf(item)] === value) delete next[keyOf(item)];
    else next[keyOf(item)] = value;
    setVotes(next);
    try {
      localStorage.setItem(storageKey(), JSON.stringify(next));
    } catch {
      // Sem armazenamento: vale só nesta sessão.
    }
  };

  const poster = (item: UnifiedTitle) => (
    <button type="button" class="m-card" aria-label={item.title} onClick={() => props.onOpenItem(item)}>
      <Show when={item.posterUrl || item.backdropUrl} fallback={<span>{item.title}</span>}>
        <img src={(item.posterUrl || item.backdropUrl)!} alt="" loading="lazy" decoding="async" />
      </Show>
    </button>
  );
  const action = (label: string, path: string, run: () => void) => (
    <button type="button" class="m-option" onClick={run}><Icon d={path} />{label}</button>
  );

  return (
    <main class="m-page">
      <header class="m-head">
        <h1>Minha MSFLIX</h1>
        <DownloadBubble onOpen={() => props.onDownloads()} />
        <button type="button" class="m-icon" aria-label="Buscar" onClick={() => props.onSearch()}>
          <Icon d="M10.500 4a6.500 6.500 0 100 13 6.500 6.500 0 000-13zM15.500 15.500L21 21" />
        </button>
        <button type="button" class="m-icon" aria-label="Menu da conta" onClick={() => setMenu(true)}>
          <Icon d="M4 6h16M4 12h16M4 18h16" />
        </button>
      </header>

      <div class="m-profile">
        <img src="/favicon.svg" alt="" width="80" height="80" />
        <strong>{props.name}</strong>
      </div>

      <button type="button" class="m-panel" onClick={() => props.onNews()}>
        <Icon d="M6 16v-5a6 6 0 0112 0v5l2 2H4zM10 21h4" />Novidades<span aria-hidden="true">›</span>
      </button>

      <Show when={props.continuing.length}>
        <section class="m-row">
          <h2>Continuar assistindo</h2>
          <div class="m-rail">
            <For each={props.continuing}>
              {(item) => (
                <article class="m-resume">
                  <button type="button" class="m-resume__art" aria-label={`Continuar ${item.title}`} onClick={(e) => props.onPlay(e, item)}>
                    <Show when={item.backdropUrl || item.posterUrl}>{(src) => <img src={src()} alt="" loading="lazy" />}</Show>
                    <Icon d="M8 5l11 7-11 7z" />
                  </button>
                  <div>
                    <span>{item.title}</span>
                    <button type="button" class="m-icon" aria-label={`Opções de ${item.title}`} onClick={() => setPicked(item)}>
                      <Icon d="M12 5h.01M12 12h.01M12 19h.01" />
                    </button>
                  </div>
                </article>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show when={isNativeApp()}>
        <section class="m-row m-downloads-section" id="m-downloads">
          <h2>Baixados</h2>
          <Show when={downloads().length} fallback={<p class="m-note">Nenhum filme baixado neste aparelho.</p>}>
            <ul class="m-downloads">
              <For each={downloads()}>
                {(item) => (
                  <li class="m-download">
                    <div class="m-download__info">
                      <strong>{item.title}</strong>
                      <small>
                        {downloadStatusLabel(item)}
                        {item.totalBytes > 0
                          ? ` · ${sizeText(item.bytesDownloaded)} de ${sizeText(item.totalBytes)}`
                          : ""}
                      </small>
                    </div>
                    <Show when={item.status !== "successful" && item.status !== "failed"}>
                      <progress class="m-download__bar" max="100" value={item.progress} aria-label={`Progresso de ${item.title}`} />
                    </Show>
                    <div class="m-download__actions">
                      <Show when={item.status === "successful"}>
                        <button type="button" class="m-chip" onClick={() => void openDownload(item.id)}>Assistir</button>
                      </Show>
                      <button type="button" class="m-chip" onClick={() => void removeDownload(item.id)}>
                        {item.status === "successful" || item.status === "failed" ? "Remover" : "Cancelar"}
                      </button>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={downloadsMessage()}>
            <p class="m-note" role="status">{downloadsMessage()}</p>
          </Show>
        </section>
      </Show>

      <section class="m-row">
        <h2 class="m-row__head">
          Minha lista
          <Show when={props.list.length > 3}>
            <button type="button" aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? "Ver menos" : "Ver tudo"}</button>
          </Show>
        </h2>
        <Show when={props.list.length} fallback={<p class="m-note">Toque em “Minha lista” em um título para guardá-lo aqui.</p>}>
          <div class={all() ? "m-grid" : "m-rail"}><For each={props.list}>{poster}</For></div>
        </Show>
      </section>

      <Show when={menu()}>
        <Sheet label="Menu da conta" onClose={() => setMenu(false)}>
          {action("Conta", "M12 4a4 4 0 100 8 4 4 0 000-8zM4 21c0-8 16-8 16 0", () => { setMenu(false); props.onAccount(); })}
          {action("Histórico", "M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l4 2", () => { setMenu(false); props.onHistory(); })}
          <Show when={props.isAdmin}>
            {action("Painel Admin", "M4 7h16M4 17h16M9 4v6M15 14v6", () => { setMenu(false); props.onAdmin(); })}
          </Show>
          <Show when={!isInstalled()}>
            {action("Instalar app no celular", "M12 3v12M7 10l5 5 5-5M5 21h14", () => void installApp().then(setHelp))}
            <Show when={help()}><p class="m-note" role="status">{help()}</p></Show>
          </Show>
          {action("Sair", "M10 4H4v16h6M9 12h11M16 8l4 4-4 4", () => props.onLogout())}
          <p class="m-note">Versão 0.1.0</p>
        </Sheet>
      </Show>

      <Show when={picked()} keyed>
        {(item) => (
          <Sheet label={item.title} onClose={() => setPicked(null)}>
            <h2 class="m-sheet__title">{item.title}</h2>
            {action("Episódios e informações", "M12 3a9 9 0 100 18 9 9 0 000-18zM12 11v6M12 7h.01", () => { setPicked(null); props.onOpenItem(item); })}
            {action(props.isInList(item) ? "Tirar da Minha lista" : "Adicionar à Minha lista", "M12 4v16M4 12h16", () => props.onToggleList(item))}
            <For each={VOTES}>
              {([value, label, path]) => (
                <button type="button" class="m-option" aria-pressed={votes()[keyOf(item)] === value} onClick={() => vote(item, value)}>
                  <Icon d={path} />{label}
                </button>
              )}
            </For>
            {action("Remover da fileira", "M6 6l12 12M18 6L6 18", () => { setPicked(null); props.onRemove(item); })}
          </Sheet>
        )}
      </Show>

      <TabBar active="mylist" onHome={() => props.onHome()} onSearch={() => props.onSearch()} onMine={() => window.scrollTo(0, 0)} />
    </main>
  );
}
