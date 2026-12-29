/**
 * Navegação por controle remoto / controle de Xbox.
 * - `[data-tv-row]`: faixa horizontal; cima/baixo troca de faixa.
 * - `[data-tv-section]`: "tela" vertical que é alinhada abaixo da navbar.
 * - `[data-tv-spot]`: destaque em que esquerda/direita troca o título (evento "tv-step").
 * Fora das faixas (busca, modais, player, login) usa a posição na tela.
 */
type Direction = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select, textarea, [tabindex="0"]';
const BACK_KEYS = new Set(["Escape", "BrowserBack", "GoBack"]);
/** Voltar no Tizen (10009) e no webOS (461). */
const BACK_CODES = new Set([10009, 461]);

const isDirection = (key: string): key is Direction =>
  key === "ArrowUp" || key === "ArrowDown" || key === "ArrowLeft" || key === "ArrowRight";

const backStack: Array<() => void> = [];

/** Telas internas (episódios, menu de temporada, trailer) tratam o "voltar" antes da navegação. */
export function pushTvBack(handler: () => void): () => void {
  backStack.push(handler);
  return () => {
    const index = backStack.lastIndexOf(handler);
    if (index >= 0) backStack.splice(index, 1);
  };
}

function scope(): HTMLElement {
  return (
    document.querySelector<HTMLElement>(".pv-panel") ??
    document.querySelector<HTMLElement>(".pv-lock") ??
    document.querySelector<HTMLElement>(".pv-paused") ??
    document.querySelector<HTMLElement>(".modal-card") ??
    document.querySelector<HTMLElement>(".cinema-player") ??
    document.querySelector<HTMLElement>(".tvd-trailer") ??
    document.querySelector<HTMLElement>(".tvd-menu") ??
    document.querySelector<HTMLElement>(".tvd") ??
    document.body
  );
}

function focusables(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) =>
      el.tabIndex !== -1 &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== "hidden" &&
      !el.closest("[inert], [aria-hidden='true']"),
  );
}

function reveal(el: HTMLElement): void {
  const scroller = el.closest<HTMLElement>("[data-tv-scroll]");
  if (scroller) {
    const padding = parseFloat(getComputedStyle(scroller).paddingLeft) || 0;
    scroller.scrollTo({ left: el.offsetLeft - padding, behavior: "smooth" });
  }
  if (el.closest(".tvn")) return;
  const section = el.closest<HTMLElement>("[data-tv-section]");
  if (section && !el.closest(".tvd")) {
    const nav = document.querySelector<HTMLElement>(".tvn")?.offsetHeight ?? 0;
    const top = section.getBoundingClientRect().top + window.scrollY - nav;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    return;
  }
  el.scrollIntoView({ block: el.closest(".tvd") ? "center" : "nearest", inline: "nearest" });
}

export function focusElement(el: HTMLElement | undefined | null): void {
  if (!el) return;
  el.focus({ preventScroll: true });
  reveal(el);
}

function focusDefault(): void {
  const root = scope();
  const items = focusables(root);
  const preferred = items.find((el) =>
    el.matches("[data-tv-autofocus], .pv-play-btn, .player-ctrl--primary, [aria-current='true'], [aria-pressed='true']"),
  );
  focusElement(preferred ?? items.find((el) => !el.closest(".tvn")) ?? items[0]);
}

const centerX = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.left + r.width / 2;
};

function moveByGeometry(current: HTMLElement, items: HTMLElement[], key: Direction): void {
  const from = current.getBoundingClientRect();
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  let best: HTMLElement | undefined;
  let bestScore = Infinity;
  let bestAligned = false;
  for (const el of items) {
    if (el === current) continue;
    const r = el.getBoundingClientRect();
    const dx = r.left + r.width / 2 - (from.left + from.width / 2);
    const dy = r.top + r.height / 2 - (from.top + from.height / 2);
    const forward = key === "ArrowRight" ? dx : key === "ArrowLeft" ? -dx : key === "ArrowDown" ? dy : -dy;
    if (forward <= 8) continue;
    // Desvio lateral medido entre as bordas: um alvo largo (barra de progresso) conta como alinhado.
    const gap = horizontal
      ? Math.max(0, r.top - from.bottom, from.top - r.bottom)
      : Math.max(0, r.left - from.right, from.left - r.right);
    const score = forward + gap * 2.2 + Math.abs(horizontal ? dy : dx) * 0.1;
    // Esquerda/direita ficam na mesma linha sempre que houver alguém nela.
    const aligned = horizontal && gap === 0;
    if (aligned !== bestAligned ? aligned : score < bestScore) {
      bestAligned = aligned;
      bestScore = score;
      best = el;
    }
  }
  focusElement(best);
}

function move(key: Direction): void {
  const root = scope();
  const items = focusables(root);
  const current = document.activeElement as HTMLElement | null;
  if (!current || !items.includes(current)) {
    focusDefault();
    return;
  }
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  if (horizontal && current.hasAttribute("data-tv-spot")) {
    current.dispatchEvent(new CustomEvent("tv-step", { detail: key === "ArrowRight" ? 1 : -1 }));
    return;
  }
  if (key === "ArrowDown" && current.classList.contains("player-track")) {
    focusElement(
      items.find((el) => el.matches(".pv-play-btn, .player-ctrl--primary")) ??
        items.find((el) => Boolean(el.closest(".pv-bottom-actions"))),
    );
    return;
  }
  const row = current.closest<HTMLElement>("[data-tv-row]");
  if (row) {
    if (horizontal) {
      const siblings = items.filter((el) => el.closest("[data-tv-row]") === row);
      focusElement(siblings[siblings.indexOf(current) + (key === "ArrowRight" ? 1 : -1)]);
      return;
    }
    const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-tv-row]")).filter((r) =>
      items.some((el) => el.closest("[data-tv-row]") === r),
    );
    const next = rows[rows.indexOf(row) + (key === "ArrowDown" ? 1 : -1)];
    row.dataset.tvLast = String(items.filter((el) => el.closest("[data-tv-row]") === row).indexOf(current));
    if (next) {
      const targets = items.filter((el) => el.closest("[data-tv-row]") === next);
      const remembered = next.dataset.tvLast ? targets[Number(next.dataset.tvLast)] : undefined;
      const x = centerX(current);
      const nearest = [...targets].sort((a, b) => Math.abs(centerX(a) - x) - Math.abs(centerX(b) - x))[0];
      // Na navbar o foco volta para a seção ativa; nas fileiras, para a última posição visitada.
      const active = targets.find((el) => el.getAttribute("aria-current") === "page");
      focusElement(active ?? remembered ?? (next.matches("[data-tv-scroll], [data-tv-first]") ? targets[0] : nearest));
      return;
    }
  }
  moveByGeometry(current, items, key);
}

const GAMEPAD_BUTTONS: Record<number, string> = {
  0: "Enter",
  1: "Back",
  2: "k",
  3: "Search",
  4: "j",
  5: "l",
  9: "k",
  12: "ArrowUp",
  13: "ArrowDown",
  14: "ArrowLeft",
  15: "ArrowRight",
};
const MEDIA_KEYS: Record<string, string> = { MediaPlayPause: "k", MediaPlay: "k", MediaPause: "k", MediaRewind: "j", MediaFastForward: "l" };
/** O Edge do Xbox pode entregar o mesmo botão como tecla e pela Gamepad API. */
const DUPLICATE_MS = 150;

export function startTvRemote(handlers: { onBack: () => void; onSearch: () => void }): () => void {
  const fromKeyboard = new Map<string, number>();
  const fromPad = new Map<string, number>();
  const held = new Map<string, number>();
  let lastPop = 0;

  const back = () => {
    const top = backStack[backStack.length - 1];
    if (
      top &&
      (document.querySelector(".pv-panel, .pv-paused, .pv-lock") ||
        !document.querySelector(".cinema-player, .modal-card"))
    ) {
      top();
    } else {
      handlers.onBack();
    }
  };

  const recent = (map: Map<string, number>, key: string) => performance.now() - (map.get(key) ?? -1e9) < DUPLICATE_MS;

  const dedupe = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    if (recent(fromPad, event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    fromKeyboard.set(event.key, performance.now());
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLInputElement | null;
    const isText = Boolean(target && (target.tagName === "TEXTAREA" || (target.tagName === "INPUT" && !["checkbox", "radio", "range", "button", "submit"].includes(target.type))));

    if (BACK_KEYS.has(event.key) || BACK_CODES.has(event.keyCode) || (event.key === "Backspace" && !isText)) {
      event.preventDefault();
      back();
      return;
    }
    const media = MEDIA_KEYS[event.key];
    if (media) {
      event.preventDefault();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: media, bubbles: true }));
      return;
    }
    if (!isDirection(event.key)) return;
    // Dentro de um campo de texto, esquerda/direita movem o cursor até chegar na borda.
    if (isText && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      const edge = event.key === "ArrowLeft" ? 0 : target!.value.length;
      if (target!.selectionStart !== null && target!.selectionStart !== edge) return;
    }
    event.preventDefault();
    move(event.key);
  };

  const press = (action: string) => {
    if (recent(fromKeyboard, action)) return;
    fromPad.set(action, performance.now());
    if (action === "Back") {
      // O botão B também pode disparar o "voltar" do navegador; espera para não voltar duas vezes.
      window.setTimeout(() => {
        if (performance.now() - lastPop > 500) back();
      }, 180);
      return;
    }
    if (action === "Search") {
      handlers.onSearch();
      return;
    }
    const active = (document.activeElement as HTMLElement | null) ?? document.body;
    if (action === "Enter" && active.matches("button, a[href], input[type='checkbox']")) {
      // Avisa o player para mostrar os controles antes do clique.
      active.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      active.click();
      return;
    }
    active.dispatchEvent(new KeyboardEvent("keydown", { key: action, bubbles: true, cancelable: true }));
  };

  const poll = () => {
    const pads = navigator.getGamepads?.() ?? [];
    const down = new Set<string>();
    for (const pad of pads) {
      if (!pad) continue;
      pad.buttons.forEach((button, index) => {
        if (button.pressed && GAMEPAD_BUTTONS[index]) down.add(GAMEPAD_BUTTONS[index]);
      });
      const [x = 0, y = 0] = pad.axes;
      if (Math.abs(x) > 0.55) down.add(x > 0 ? "ArrowRight" : "ArrowLeft");
      if (Math.abs(y) > 0.55) down.add(y > 0 ? "ArrowDown" : "ArrowUp");
    }
    const now = performance.now();
    for (const action of down) {
      const next = held.get(action);
      if (next === undefined) {
        press(action);
        held.set(action, now + 420);
      } else if (isDirection(action) && now >= next) {
        press(action);
        held.set(action, now + 130);
      }
    }
    for (const action of Array.from(held.keys())) if (!down.has(action)) held.delete(action);
  };

  // Sem isso o Edge do Xbox move um cursor de mouse em vez de entregar o controle à página.
  const nav = navigator as Navigator & { gamepadInputEmulation?: string };
  const previousEmulation = nav.gamepadInputEmulation;
  nav.gamepadInputEmulation = "gamepad";

  const onPop = () => {
    lastPop = performance.now();
  };
  const keepFocus = () => {
    const active = document.activeElement;
    if (!active || active === document.body || !scope().contains(active)) focusDefault();
  };

  // Destaca o foco também fora do app logado (tela de login).
  document.documentElement.classList.add("tv-remote");
  window.addEventListener("keydown", dedupe, true);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("popstate", onPop);
  const pollTimer = window.setInterval(poll, 50);
  const focusTimer = window.setInterval(keepFocus, 400);

  return () => {
    nav.gamepadInputEmulation = previousEmulation;
    document.documentElement.classList.remove("tv-remote");
    window.removeEventListener("keydown", dedupe, true);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("popstate", onPop);
    window.clearInterval(pollTimer);
    window.clearInterval(focusTimer);
  };
}
