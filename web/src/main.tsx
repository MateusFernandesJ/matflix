import { render } from "solid-js/web";
import { App } from "./app";
import "./styles.css";
import { startSnow } from "./snow";

console.warn(
  "[SAMFLIX][PLAYER-DIAGNOSTIC] build=bb8dbdb player-fix=play-pause, voltar, cache; se esta mensagem apareceu, o bundle novo está carregado.",
);

render(() => <App />, document.getElementById("root")!);
// Remove o splash estático do index.html depois que o Solid montou a árvore.
document.getElementById("boot-static")?.remove();

void startSnow();

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
