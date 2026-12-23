import { ArrowBackIcon, PlayIcon } from "./icons";

type NotFoundPageProps = {
  onGoHome: () => void;
  onGoBack: () => void;
};

export function NotFoundPage(props: NotFoundPageProps) {
  return (
    <div class="notfound-page">
      <div class="notfound-backdrop" aria-hidden="true">
        <span class="notfound-vignette" />
        <span class="notfound-beam" />
      </div>

      <header class="notfound-header">
        <div class="notfound-header__inner">
          <button
            type="button"
            class="brand-btn focusable"
            onClick={props.onGoHome}
            aria-label="Voltar ao SAMFLIX"
          >
            <img src="/logo.svg" alt="SAMFLIX" class="brand-logo brand-logo--lg" width="500" height="153" />
          </button>
        </div>
      </header>

      <main class="notfound-main">
        <div class="notfound-stage">
          <div class="notfound-code" aria-label="Erro 404">
            <span class="notfound-digit" aria-hidden="true">4</span>

            <span class="notfound-aperture" aria-hidden="true">
              <span class="notfound-ring-track" />
              <span class="notfound-ring-sweep" />
              <span class="notfound-lens">
                <svg
                  class="notfound-shutter"
                  viewBox="0 0 120 120"
                  fill="none"
                  xmlns="http://www.w3.org/2000/svg"
                >
                  <circle class="notfound-shutter__edge" cx="60" cy="60" r="50" stroke-width="1" />
                  <circle class="notfound-shutter__cut" cx="60" cy="24" r="7.5" />
                  <circle class="notfound-shutter__cut" cx="91.2" cy="42" r="7.5" />
                  <circle class="notfound-shutter__cut" cx="91.2" cy="78" r="7.5" />
                  <circle class="notfound-shutter__cut" cx="60" cy="96" r="7.5" />
                  <circle class="notfound-shutter__cut" cx="28.8" cy="78" r="7.5" />
                  <circle class="notfound-shutter__cut" cx="28.8" cy="42" r="7.5" />
                </svg>
                <span class="notfound-core" />
              </span>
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
