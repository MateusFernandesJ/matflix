import { render } from "solid-js/web";
import { App } from "./app";
import "./styles.css";

render(() => <App />, document.getElementById("root")!);
// Remove o splash estático do index.html depois que o Solid montou a árvore.
document.getElementById("boot-static")?.remove();

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
