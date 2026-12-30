import { onCleanup } from "solid-js";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Leva o foco ao diálogo, prende o Tab dentro dele e devolve o foco ao fechar. */
export function trapDialogFocus(dialog: HTMLElement, autoFocus = true): void {
  const opener = document.activeElement as HTMLElement | null;
  dialog.tabIndex = -1;
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
    if (!items.length) return;
    const edge = event.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement !== edge && document.activeElement !== dialog) return;
    event.preventDefault();
    items[event.shiftKey ? items.length - 1 : 0].focus();
  });
  if (autoFocus) queueMicrotask(() => dialog.focus({ preventScroll: true }));
  onCleanup(() => {
    // Na TV o controle remoto já gerencia o foco.
    if (autoFocus) queueMicrotask(() => opener?.isConnected && opener.focus({ preventScroll: true }));
  });
}
