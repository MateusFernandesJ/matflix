import { createSignal } from "solid-js";

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<unknown> };
const [prompt, setPrompt] = createSignal<InstallEvent | null>(null);

// O navegador dispara isto cedo: por isso o módulo é importado junto com o app.
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  setPrompt(e as InstallEvent);
});
window.addEventListener("appinstalled", () => setPrompt(null));

export const isInstalled = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** Abre o instalador nativo; devolve o passo a passo quando o navegador não oferece um (iPhone, por exemplo). */
export async function installApp(): Promise<string> {
  const event = prompt();
  if (event) {
    await event.prompt();
    setPrompt(null);
    return "";
  }
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    ? "No Safari, toque em Compartilhar e depois em “Adicionar à Tela de Início”."
    : "No menu ⋮ do navegador, toque em “Instalar app” ou “Adicionar à tela inicial”.";
}
