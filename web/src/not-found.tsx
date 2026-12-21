import { ArrowBackIcon, PlayIcon } from "./icons";

type NotFoundPageProps = {
  onGoHome: () => void;
  onGoBack: () => void;
};

export function NotFoundPage(props: NotFoundPageProps) {
  return (
    <div class="notfound-page">
      <div class="notfound-atmosphere" aria-hidden="true">
        <span class="notfound-beam" />
        <span class="notfound-glow" />
        <span class="notfound-scan" />
      </div>

      <header class="notfound-header">
        <div class="notfound-header__inner">
          <button
            type="button"
            class="brand-btn focusable"
            onClick={props.onGoHome}
            aria-label="Voltar ao SAMFLIX"
          >
            <img src="/logo.svg" alt="SAMFLIX" class="brand-logo brand-logo--lg" />
          </button>
        </div>
      </header>

      <main class="notfound-main">
        <div class="notfound-stage">
          <div class="notfound-code" aria-label="Erro 404">
            <span class="notfound-digit" aria-hidden="true">4</span>

            <span class="notfound-reel-wrap" aria-hidden="true">
              <span class="notfound-reel-halo" />
              <svg
                class="notfound-reel"
                viewBox="0 0 160 160"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                <circle class="notfound-reel__rim" cx="80" cy="80" r="72" stroke-width="6" />
                <circle class="notfound-reel__inner" cx="80" cy="80" r="58" stroke-width="1.5" />
                <circle class="notfound-reel__hole" cx="80" cy="40" r="14" />
                <circle class="notfound-reel__hole" cx="114.6" cy="60" r="14" />
                <circle class="notfound-reel__hole" cx="114.6" cy="100" r="14" />
                <circle class="notfound-reel__hole" cx="80" cy="120" r="14" />
                <circle class="notfound-reel__hole" cx="45.4" cy="100" r="14" />
                <circle class="notfound-reel__hole" cx="45.4" cy="60" r="14" />
                <circle class="notfound-reel__hub" cx="80" cy="80" r="18" />
                <circle class="notfound-reel__spindle" cx="80" cy="80" r="6" />
              </svg>
              <span class="notfound-strip" />
            </span>

            <span class="notfound-digit" aria-hidden="true">4</span>
          </div>

          <h1 class="notfound-title">Fora de cartaz</h1>
          <p class="notfound-copy">
            Esta sessão não foi encontrada ou o endereço mudou.
          </p>

          <div class="notfound-actions">
            <button
              type="button"
              class="btn btn--red focusable"
              onClick={props.onGoHome}
            >
              <PlayIcon size={18} />
              <span>Voltar ao catálogo</span>
            </button>
            <button
              type="button"
              class="btn btn--secondary focusable"
              onClick={props.onGoBack}
            >
              <ArrowBackIcon size={18} />
              <span>Página anterior</span>
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
