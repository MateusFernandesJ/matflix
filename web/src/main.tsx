import { render } from "solid-js/web";
import { App } from "./app";
// admin.css precisa vir antes de styles.css para manter a cascata original.
import "./styles/admin.css";
import "./styles.css";

// Após um novo deploy, chunks antigos deixam de existir: recarrega uma vez (sem loop e nunca offline).
window.addEventListener("vite:preloadError", () => {
  try {
    const key = "msflix:chunk-reload";
    if (!navigator.onLine || Date.now() - Number(sessionStorage.getItem(key) || 0) < 60_000) return;
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  } catch {
    // sessionStorage bloqueado: não arrisca loop de recarga.
  }
});

render(() => <App />, document.getElementById("root")!);
// Remove o splash estático do index.html depois que o Solid montou a árvore.
document.getElementById("boot-static")?.remove();

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
