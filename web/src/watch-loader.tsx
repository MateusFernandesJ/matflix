import { Show, createSignal } from "solid-js";
import { MSLoader } from "../../msflix-motion/src/kit/MSLoader";
import { mobileMode } from "./mobile/mode";
import "./styles/watch-loader.css";

const [phase, setPhase] = createSignal<"off" | "on" | "leaving">("off");
export const watchLoadingPhase = phase;
let shownAt = 0;
let timer: number | undefined;

/** Chamar dentro do clique em "Assistir": o navegador só libera tela cheia a partir de um toque. */
export function startWatchLoading() {
  if (mobileMode() && !document.fullscreenElement) {
    document.documentElement
      .requestFullscreen?.()
      .then(() => (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("landscape"))
      .catch(() => undefined);
  }
  if (phase() === "on") return;
  window.clearTimeout(timer);
  shownAt = Date.now();
  setPhase("on");
  // Segurança: nunca prende a pessoa no carregamento.
  timer = window.setTimeout(() => stopWatchLoading(), 25000);
}

/** `then` roda quando o loader começa a sair, para a próxima cena cruzar com ele. */
export function stopWatchLoading(then?: () => void) {
  if (phase() !== "on") return then?.();
  window.clearTimeout(timer);
  // Tempo mínimo na tela, para não piscar quando o vídeo vem do cache.
  timer = window.setTimeout(() => {
    setPhase("leaving");
    then?.();
    timer = window.setTimeout(() => setPhase("off"), 350);
  }, Math.max(0, 600 - (Date.now() - shownAt)));
}

export function WatchLoader() {
  return (
    <Show when={phase() !== "off"}>
      <div class="watch-loader" classList={{ "is-leaving": phase() === "leaving" }} role="status" aria-label="Carregando vídeo">
        <MSLoader kind="sweep" variant="logo" speed={0.75} />
      </div>
    </Show>
  );
}
