import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import type { UnifiedEpisode, UnifiedSeason } from "./catalog";
import { speedPositionPercent } from "./player-controls";
import "./styles/player-panels.css";

export type Choice = {
  label: string;
  hint?: string;
  value?: number;
  active: boolean;
  pick: () => void;
};

export type SubLook = {
  size: number;
  height: number;
  color: string;
  background: string;
  shadow: boolean;
  font?: string;
  bold?: boolean;
};

type Props = {
  kind: "episodes" | "subtitles" | "speed" | "quality";
  onClose: () => void;
  seasons: UnifiedSeason[];
  season: number;
  episode?: number;
  currentProgress?: number;
  episodes: UnifiedEpisode[];
  loadEpisodes?: (season: number) => Promise<UnifiedEpisode[]>;
  onEpisode: (episode: UnifiedEpisode) => void;
  poster?: string | null;
  subs: Choice[];
  subsNote: string;
  audios: Choice[];
  speeds: Choice[];
  activeSpeed: number;
  sources: Choice[];
  look: SubLook;
  colors: { value: string; name: string }[];
  onLook: (look: Partial<SubLook>) => void;
  onResetLook: () => void;
  onRegisterBack?: (handler: (() => boolean) | null) => void;
};

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" fill="currentColor" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor" />
    </svg>
  );
}

function PlayGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 5v14l11-7z" fill="currentColor" />
    </svg>
  );
}

function DropDownGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m7 10 5 5 5-5z" fill="currentColor" />
    </svg>
  );
}

function formatRuntime(minutes: number | null | undefined): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return "";
  const total = Math.round(minutes);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

function OptionList(props: { items: Choice[]; empty: string }) {
  return (
    <div class="pn-list" role="listbox">
      <For each={props.items} fallback={<p class="pn-note">{props.empty}</p>}>
        {(c) => (
          <button
            type="button"
            class="pn-item"
            role="option"
            aria-selected={c.active}
            aria-pressed={c.active}
            onClick={c.pick}
          >
            <span class="pn-item__label">
              {c.label}
              <Show when={c.hint}>
                <small>{c.hint}</small>
              </Show>
            </span>
            <span class="pn-item__check" aria-hidden="true">
              <CheckGlyph />
            </span>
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
  let root: HTMLDivElement | undefined;
  let rail: HTMLDivElement | undefined;
  let request = 0;

  onMount(() => {
    const active =
      root?.querySelector<HTMLElement>("[aria-current='true']") ??
      root?.querySelector<HTMLElement>("[aria-selected='true']") ??
      root?.querySelector<HTMLElement>("[aria-pressed='true']") ??
      root?.querySelector<HTMLElement>("button");
    active?.scrollIntoView({ inline: "center", block: "nearest" });
    active?.focus({ preventScroll: true });

    props.onRegisterBack?.(() => {
      if (menu()) {
        setMenu(false);
        return true;
      }
      if (editing()) {
        setEditing(false);
        return true;
      }
      return false;
    });
    onCleanup(() => props.onRegisterBack?.(null));
  });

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

  const seasonName = () => {
    const match = props.seasons.find((s) => s.seasonNumber === season());
    return match?.name || `Temporada ${season()}`;
  };

  const progressWidth = () => {
    const pct = Math.round(Math.max(0, Math.min(1, props.currentProgress ?? 0)) * 100);
    return `${Math.max(pct, 6)}%`;
  };

  const group = <K extends keyof SubLook>(title: string, key: K, options: [SubLook[K], string][]) => (
    <fieldset>
      <legend>{title}</legend>
      <For each={options}>
        {([value, label]) => (
          <button
            type="button"
            aria-pressed={(props.look[key] ?? options[0][0]) === value}
            onClick={() => props.onLook({ [key]: value })}
          >
            {label}
          </button>
        )}
      </For>
    </fieldset>
  );

  return (
    <div
      ref={root}
      class="pv-panel"
      classList={{ "pv-panel--speed": props.kind === "speed" }}
      role="dialog"
      aria-modal="true"
      aria-label={
        props.kind === "episodes"
          ? "Episódios"
          : props.kind === "subtitles"
            ? "Áudio e legendas"
            : props.kind === "speed"
              ? "Velocidade de reprodução"
              : "Fontes de reprodução"
      }
      data-lenis-prevent
      onClick={(e) => {
        e.stopPropagation();
        if (props.kind === "speed" && e.target === e.currentTarget) {
          props.onClose();
          return;
        }
        setMenu(false);
      }}
    >
      <Show when={props.kind === "episodes"}>
        <div class="pn-header">
          <div class="pn-season">
            <button
              type="button"
              class="pn-season-btn"
              aria-haspopup="listbox"
              aria-expanded={menu()}
              onClick={(e) => {
                e.stopPropagation();
                if (props.seasons.length <= 1) return;
                setMenu(!menu());
              }}
            >
              <span>{seasonName()}</span>
              <Show when={props.seasons.length > 1}>
                <DropDownGlyph />
              </Show>
            </button>
            <Show when={menu() && props.seasons.length > 1}>
              <div class="pn-season-menu" role="listbox" aria-label="Selecionar temporada">
                <For each={props.seasons}>
                  {(s) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={s.seasonNumber === season()}
                      onClick={() => void choose(s.seasonNumber)}
                    >
                      {s.name || `Temporada ${s.seasonNumber}`}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <button type="button" class="pn-close" aria-label="Fechar episódios" onClick={() => props.onClose()}>
            <CloseGlyph />
          </button>
        </div>

        <div ref={rail} class="pn-rail no-scrollbar" data-tv-row>
          <Show when={!loading()} fallback={<p class="pn-note">Carregando episódios...</p>}>
            <For each={list()} fallback={<p class="pn-note">Nenhum episódio nesta temporada.</p>}>
              {(ep) => {
                const isActive = () => season() === props.season && ep.episodeNumber === props.episode;
                const runtime = () => formatRuntime(ep.runtimeMinutes);
                return (
                  <button
                    type="button"
                    class="pn-ep"
                    aria-current={isActive() ? "true" : undefined}
                    onClick={() => props.onEpisode(ep)}
                  >
                    <div class="pn-ep__thumb">
                      <Show when={ep.thumbnailUrl || props.poster} fallback={<i />}>
                        {(src) => <img src={src()} alt={ep.name} loading="lazy" decoding="async" />}
                      </Show>
                      <Show
                        when={isActive()}
                        fallback={
                          <span class="pn-ep__play" aria-hidden="true">
                            <span>
                              <PlayGlyph />
                            </span>
                          </span>
                        }
                      >
                        <div class="pn-ep__progress" aria-hidden="true">
                          <div style={{ width: progressWidth() }} />
                        </div>
                      </Show>
                    </div>
                    <strong class="pn-ep__title">{ep.name || `Episódio ${ep.episodeNumber}`}</strong>
                    <Show when={runtime()}>
                      <span class="pn-ep__meta">{runtime()}</span>
                    </Show>
                    <Show when={ep.overview}>
                      <p class="pn-ep__desc">{ep.overview}</p>
                    </Show>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>
      </Show>

      <Show when={props.kind === "subtitles"}>
        <div class="pn-top-end">
          <button type="button" class="pn-close" aria-label="Fechar áudio e legendas" onClick={() => props.onClose()}>
            <CloseGlyph />
          </button>
        </div>

        <Show
          when={!editing()}
          fallback={
            <div class="pn-edit-wrap">
              <div class="pn-edit">
                <p class="pn-preview">
                  <span
                    style={{
                      color: props.look.color,
                      background: props.look.background,
                      "font-size": `${props.look.size / 100}em`,
                      "font-family": props.look.font,
                      "font-weight": props.look.bold ? 700 : 400,
                      "text-shadow": props.look.shadow ? "0 1px 3px #000, 0 0 2px #000" : "none",
                    }}
                  >
                    Assim ficam as suas legendas
                  </span>
                </p>
                {group("Tamanho", "size", [[70, "Mínima"], [85, "Pequena"], [100, "Média"], [130, "Grande"], [160, "Enorme"]])}
                {group("Fonte", "font", [["sans-serif", "Padrão"], ["serif", "Serifada"], ["monospace", "Mono"], ["cursive", "Manuscrita"]])}
                {group("Peso", "bold", [[false, "Normal"], [true, "Negrito"]])}
                {group("Cor", "color", props.colors.map((c) => [c.value, c.name] as [string, string]))}
                {group("Fundo", "background", [["transparent", "Sem fundo"], ["rgba(0, 0, 0, 0.3)", "Leve"], ["rgba(0, 0, 0, 0.55)", "Escuro"], ["rgba(0, 0, 0, 0.9)", "Preto"]])}
                {group("Contorno", "shadow", [[false, "Desativado"], [true, "Ativado"]])}
                {group("Altura", "height", [[0, "Rente"], [28, "Padrão"], [60, "Alta"], [100, "Muito alta"]])}
              </div>
              <div class="pn-edit-actions">
                <button type="button" class="pn-pill" onClick={() => props.onResetLook()}>
                  Restaurar padrão
                </button>
                <button type="button" class="pn-pill pn-pill--primary" onClick={() => setEditing(false)}>
                  Voltar
                </button>
              </div>
            </div>
          }
        >
          <div class="pn-cols">
            <section>
              <h2>Áudio</h2>
              <OptionList items={props.audios} empty="Faixa original do arquivo" />
            </section>
            <section>
              <h2>Legendas</h2>
              <OptionList items={props.subs} empty={props.subsNote} />
            </section>
          </div>
          <div class="pn-footer-actions">
            <button type="button" class="pn-pill" onClick={() => setEditing(true)}>
              Editar legenda
            </button>
          </div>
        </Show>
      </Show>

      <Show when={props.kind === "speed"}>
        <div class="pn-speed-bar">
          <div class="pn-speed-bar__inner">
            <div class="pn-speed-stepper">
              <div class="pn-speed-track" aria-hidden="true">
                <div class="pn-speed-track__fill" style={{ width: `${speedPositionPercent(props.activeSpeed)}%` }} />
              </div>
              <div class="pn-speed-stops" role="radiogroup" aria-label="Velocidade de reprodução">
                <For each={props.speeds}>
                  {(c) => (
                    <button
                      type="button"
                      class="pn-speed-stop"
                      role="radio"
                      aria-checked={c.active}
                      aria-label={c.label}
                      onClick={c.pick}
                    >
                      <span class="pn-speed-stop__thumb" />
                    </button>
                  )}
                </For>
              </div>
              <div class="pn-speed-labels">
                <For each={props.speeds}>
                  {(c) => (
                    <button
                      type="button"
                      class="pn-speed-label"
                      classList={{ "is-active": c.active }}
                      tabindex={-1}
                      onClick={c.pick}
                    >
                      {c.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <button type="button" class="pn-speed-close" aria-label="Fechar velocidade" onClick={() => props.onClose()}>
              <CloseGlyph />
            </button>
          </div>
        </div>
      </Show>

      <Show when={props.kind === "quality"}>
        <div class="pn-card">
          <div class="pn-card__head">
            <h2>Fontes disponíveis</h2>
            <button type="button" class="pn-close" aria-label="Fechar fontes" onClick={() => props.onClose()}>
              <CloseGlyph />
            </button>
          </div>
          <OptionList items={props.sources} empty="Nenhuma outra fonte disponível." />
        </div>
      </Show>
    </div>
  );
}
