import { For, Show, createSignal, onMount } from "solid-js";
import type { UnifiedEpisode, UnifiedSeason } from "./catalog";
import "./styles/player-panels.css";

export type Choice = { label: string; hint?: string; active: boolean; pick: () => void };
export type SubLook = { size: number; height: number; color: string; background: string; shadow: boolean; font?: string; bold?: boolean };

type Props = {
  kind: "episodes" | "subtitles" | "speed" | "quality";
  onClose: () => void;
  seasons: UnifiedSeason[];
  season: number;
  episode?: number;
  episodes: UnifiedEpisode[];
  loadEpisodes?: (season: number) => Promise<UnifiedEpisode[]>;
  onEpisode: (episode: UnifiedEpisode) => void;
  poster?: string | null;
  subs: Choice[];
  subsNote: string;
  audios: Choice[];
  speeds: Choice[];
  sources: Choice[];
  look: SubLook;
  colors: { value: string; name: string }[];
  onLook: (look: Partial<SubLook>) => void;
  onResetLook: () => void;
};

function List(props: { items: Choice[]; empty: string }) {
  return (
    <div class="pn-list">
      <For each={props.items} fallback={<p class="pn-note">{props.empty}</p>}>
        {(c) => (
          <button type="button" class="pn-item" aria-pressed={c.active} onClick={c.pick}>
            <span>{c.label}<Show when={c.hint}><small>{c.hint}</small></Show></span>
          </button>
        )}
      </For>
    </div>
  );
}

export default function PlayerPanel(props: Props) {
  const [season, setSeason] = createSignal(props.season);
  const [list, setList] = createSignal(props.episodes);
  const [loading, setLoading] = createSignal(false);
  const [menu, setMenu] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  let rail: HTMLDivElement | undefined;
  let request = 0;

  onMount(() => rail?.querySelector('[aria-current="true"]')?.scrollIntoView({ inline: "center", block: "nearest" }));

  const choose = async (n: number) => {
    setMenu(false);
    setSeason(n);
    const id = ++request;
    setLoading(true);
    const found = n === props.season ? props.episodes : await props.loadEpisodes?.(n).catch(() => []);
    if (id !== request) return;
    setList(found ?? []);
    setLoading(false);
    rail?.scrollTo(0, 0);
  };

  const group = <K extends keyof SubLook>(title: string, key: K, options: [SubLook[K], string][]) => (
    <fieldset>
      <legend>{title}</legend>
      <For each={options}>
        {([value, label]) => (
          <button type="button" aria-pressed={(props.look[key] ?? options[0][0]) === value} onClick={() => props.onLook({ [key]: value })}>{label}</button>
        )}
      </For>
    </fieldset>
  );

  return (
    <div class="pv-panel" role="dialog" aria-modal="true" data-lenis-prevent onClick={(e) => { e.stopPropagation(); setMenu(false); }}>
      <button type="button" class="pn-close" aria-label="Fechar" onClick={() => props.onClose()}>✕</button>

      <Show when={props.kind === "episodes"}>
        <div class="pn-season">
          <button type="button" aria-haspopup="listbox" aria-expanded={menu()} onClick={(e) => { e.stopPropagation(); setMenu(!menu()); }}>
            Temporada {season()} ▾
          </button>
          <Show when={menu() && props.seasons.length}>
            <div role="listbox">
              <For each={props.seasons}>
                {(s) => (
                  <button type="button" role="option" aria-selected={s.seasonNumber === season()} onClick={() => void choose(s.seasonNumber)}>
                    {s.name || `Temporada ${s.seasonNumber}`}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <div ref={rail} class="pn-rail">
          <Show when={!loading()} fallback={<p class="pn-note">Carregando episódios</p>}>
            <For each={list()} fallback={<p class="pn-note">Nenhum episódio nesta temporada.</p>}>
              {(ep) => (
                <button type="button" class="pn-ep" aria-current={season() === props.season && ep.episodeNumber === props.episode} onClick={() => props.onEpisode(ep)}>
                  <Show when={ep.thumbnailUrl || props.poster} fallback={<i />}>{(src) => <img src={src()} alt="" loading="lazy" decoding="async" />}</Show>
                  <strong>{ep.episodeNumber}. {ep.name}</strong>
                  <p>{ep.overview}</p>
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>

      <Show when={props.kind === "subtitles" && !editing()}>
        <div class="pn-cols">
          <section><h2>Legendas</h2><List items={props.subs} empty={props.subsNote} /></section>
          <section><h2>Áudio e dublagem</h2><List items={props.audios} empty="Faixa original do arquivo" /></section>
        </div>
        <button type="button" class="pn-pill" onClick={() => setEditing(true)}>Editar legenda</button>
      </Show>

      <Show when={props.kind === "subtitles" && editing()}>
        <div class="pn-edit">
          <p class="pn-preview">
            <span style={{ color: props.look.color, background: props.look.background, "font-size": `${props.look.size / 100}em`, "font-family": props.look.font, "font-weight": props.look.bold ? 700 : 400, "text-shadow": props.look.shadow ? "0 1px 3px #000, 0 0 2px #000" : "none" }}>
              Assim ficam as suas legendas
            </span>
          </p>
          {group("Tamanho", "size", [[100, "Média"], [70, "Mínima"], [85, "Pequena"], [130, "Grande"], [160, "Enorme"]])}
          {group("Fonte", "font", [["sans-serif", "Padrão"], ["serif", "Serifada"], ["monospace", "Mono"], ["cursive", "Manuscrita"]])}
          {group("Peso", "bold", [[false, "Normal"], [true, "Negrito"]])}
          {group("Cor", "color", props.colors.map((c) => [c.value, c.name] as [string, string]))}
          {group("Fundo", "background", [["transparent", "Sem fundo"], ["rgba(0, 0, 0, 0.3)", "Leve"], ["rgba(0, 0, 0, 0.55)", "Escuro"], ["rgba(0, 0, 0, 0.9)", "Preto"]])}
          {group("Contorno", "shadow", [[false, "Desativado"], [true, "Ativado"]])}
          {group("Altura", "height", [[28, "Padrão"], [0, "Rente"], [60, "Alta"], [100, "Muito alta"]])}
          <button type="button" class="pn-pill" onClick={() => props.onResetLook()}>Restaurar padrão</button>
        </div>
        <button type="button" class="pn-pill" onClick={() => setEditing(false)}>Voltar</button>
      </Show>

      <Show when={props.kind === "speed"}>
        <div class="pn-card">
          <h2>Velocidade</h2>
          <div class="pv-stops">
            <For each={props.speeds}>{(c) => <button type="button" aria-pressed={c.active} onClick={c.pick}><i />{c.label}</button>}</For>
          </div>
        </div>
      </Show>

      <Show when={props.kind === "quality"}>
        <div class="pn-card"><h2>Fontes</h2><List items={props.sources} empty="Nenhuma outra fonte disponível." /></div>
      </Show>
    </div>
  );
}
