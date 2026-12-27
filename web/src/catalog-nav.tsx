import { For, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { DropDownIcon, SearchIcon } from "./icons";

export type CatalogNavId = "home" | "series" | "movies" | "anime" | "news" | "mylist" | "languages";

const NAV_ITEMS: Array<{ id: CatalogNavId; label: string }> = [
  { id: "home", label: "Início" },
  { id: "series", label: "Séries" },
  { id: "movies", label: "Filmes" },
  { id: "anime", label: "Animes" },
  { id: "news", label: "Novidades" },
  { id: "mylist", label: "Minha lista" },
  // The Stitch reference links "Idiomas" to the Categories screen.
  { id: "languages", label: "Idiomas" },
];

function NavLinks(props: { active: () => CatalogNavId | null; onNavigate: (id: CatalogNavId) => void }) {
  let trackEl: HTMLDivElement | undefined;
  const [pill, setPill] = createSignal({ x: 0, width: 0, visible: false });

  const updatePill = () => {
    const active = trackEl?.querySelector<HTMLElement>(".ch-nav__link.is-active");
    if (!trackEl || !active) return;
    const trackRect = trackEl.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    setPill({ x: activeRect.left - trackRect.left, width: activeRect.width, visible: true });
  };

  createEffect(() => {
    props.active();
    queueMicrotask(updatePill);
  });

  onMount(() => {
    window.addEventListener("resize", updatePill);
    updatePill();
    onCleanup(() => window.removeEventListener("resize", updatePill));
  });

  return (
    <div class="ch-nav__links-track" ref={trackEl}>
      <span
        class="ch-nav__active-pill"
        aria-hidden="true"
        style={{
          transform: `translateX(${pill().x}px)`,
          width: `${pill().width}px`,
          opacity: pill().visible ? 1 : 0,
        }}
      />
      <For each={NAV_ITEMS}>
        {(item) => (
          <button
            type="button"
            class="ch-nav__link nav-item focusable"
            classList={{ "is-active": props.active() === item.id }}
            aria-current={props.active() === item.id ? "page" : undefined}
            onClick={() => props.onNavigate(item.id)}
          >
            {item.label}
          </button>
        )}
      </For>
    </div>
  );
}

function BellIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}

/**
 * Shared MSFLIX navbar.
 * - Home: transparent-to-black ramp driven by the hero scroll.
 * - Sub-pages (`solid`): fixed solid black (#000000), as in the Stitch screens.
 */
export function CatalogNavbar(props: {
  active: () => CatalogNavId | null;
  solid?: boolean;
  profileOpen: boolean;
  profileMenu: () => JSX.Element;
  onNavigate: (id: CatalogNavId) => void;
  onOpenSearch: () => void;
  onToggleProfile: () => void;
}) {
  const [progress, setProgress] = createSignal(0);

  if (!props.solid) {
    onMount(() => {
      const onScroll = () => {
        // 0 at the top of the page, 1 when the hero is fully scrolled past: the navbar goes black linearly.
        const hero = document.querySelector<HTMLElement>(".ch-hero");
        const heroHeight = hero?.offsetHeight ?? window.innerHeight;
        setProgress(heroHeight > 0 ? Math.min(1, Math.max(0, window.scrollY / heroHeight)) : 0);
      };
      window.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("resize", onScroll);
      onScroll();
      onCleanup(() => {
        window.removeEventListener("scroll", onScroll);
        window.removeEventListener("resize", onScroll);
      });
    });
  }

  return (
    <header
      class="ch-nav"
      classList={{ "ch-nav--solid": props.solid === true }}
      style={props.solid ? undefined : `--ch-nav-progress:${progress()}`}
    >
      <div class="ch-nav__inner">
        <div class="ch-nav__left">
          <a
            href="/"
            class="ch-nav__brand nav-item focusable"
            aria-label="MSFLIX — Início"
            onClick={(event) => {
              event.preventDefault();
              props.onNavigate("home");
            }}
          >
            <img src="/logo.svg" alt="MSFLIX" class="brand-logo" width="500" height="199" />
          </a>

          <nav class="ch-nav__links" aria-label="Navegação principal">
            <NavLinks active={props.active} onNavigate={props.onNavigate} />
          </nav>
        </div>

        <div class="ch-nav__actions">
          <button
            type="button"
            class="ch-nav__icon nav-item focusable"
            aria-label="Pesquisar no catálogo"
            onClick={() => props.onOpenSearch()}
          >
            <SearchIcon size={26} />
          </button>

          {/* TODO: notificações ainda não têm painel; botão mantido pelo design. */}
          <button type="button" class="ch-nav__icon nav-item focusable" aria-label="Notificações">
            <BellIcon />
          </button>

          <div class="profile-wrap">
            <button
              type="button"
              class="ch-nav__profile nav-item focusable"
              aria-label="Perfil e preferências"
              aria-haspopup="dialog"
              aria-expanded={props.profileOpen}
              onClick={() => props.onToggleProfile()}
            >
              <span class="ch-nav__avatar">
                <svg viewBox="0 0 32 32" aria-hidden="true">
                  <rect width="32" height="32" fill="var(--ch-avatar-blue)" />
                  <circle cx="11" cy="12" r="1.6" fill="var(--dark-on-surface)" />
                  <circle cx="21" cy="12" r="1.6" fill="var(--dark-on-surface)" />
                  <path d="M10 19 C13 22.5, 19 22.5, 22 19" stroke="var(--dark-on-surface)" stroke-width="2" stroke-linecap="round" fill="none" />
                </svg>
              </span>
              <DropDownIcon size={22} />
            </button>
            <Show when={props.profileOpen}>{props.profileMenu()}</Show>
          </div>
        </div>
      </div>

      <nav class="ch-nav__mobile" aria-label="Navegação principal">
        <NavLinks active={props.active} onNavigate={props.onNavigate} />
      </nav>
    </header>
  );
}
