import { For, Show, createSignal } from "solid-js";
import { EyeIcon, EyeOffIcon } from "./icons";

export type AuthUser = {
  user: string;
  name: string;
  initial: string;
};

type LoginScreenProps = {
  onSuccess: (user: AuthUser) => void;
};

const POSTER_VARIANTS = [
  "crimson",
  "noir",
  "amber",
  "teal",
  "slate",
  "burgundy",
  "forest",
  "ochre",
] as const;

type PosterRow = {
  id: number;
  offsetClass: string;
  tiles: (typeof POSTER_VARIANTS)[number][];
};

const POSTER_ROWS: PosterRow[] = [
  {
    id: 0,
    offsetClass: "login-wall__row--drift-a",
    tiles: ["slate", "crimson", "noir", "amber", "teal", "burgundy", "forest", "ochre"],
  },
  {
    id: 1,
    offsetClass: "login-wall__row--drift-b",
    tiles: ["amber", "forest", "burgundy", "slate", "crimson", "ochre", "noir", "teal"],
  },
  {
    id: 2,
    offsetClass: "login-wall__row--drift-a",
    tiles: ["teal", "noir", "ochre", "crimson", "forest", "slate", "burgundy", "amber"],
  },
  {
    id: 3,
    offsetClass: "login-wall__row--drift-b",
    tiles: ["burgundy", "slate", "teal", "noir", "amber", "crimson", "ochre", "forest"],
  },
  {
    id: 4,
    offsetClass: "login-wall__row--drift-a",
    tiles: ["ochre", "crimson", "forest", "slate", "burgundy", "teal", "amber", "noir"],
  },
];

export function LoginScreen(props: LoginScreenProps) {
  const [username, setUsername] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [remember, setRemember] = createSignal(true);
  const [showPassword, setShowPassword] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal("");

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    const user = username().trim();
    const pass = password();

    if (!user || !pass) {
      setError("Informe usuário e senha para continuar.");
      return;
    }

    setSubmitting(true);
    setError("");

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: user,
          password: pass,
          remember: remember(),
        }),
      });

      const payload = (await response.json().catch(() => null)) as
        | (AuthUser & { error?: string })
        | null;

      if (!response.ok) {
        if (response.status === 429) {
          const retryAfter = response.headers.get("Retry-After");
          setError(
            payload?.error ||
              (retryAfter
                ? `Muitas tentativas. Aguarde ${Math.ceil(Number(retryAfter) / 60)} minutos.`
                : "Muitas tentativas. Tente novamente mais tarde."),
          );
          return;
        }
        setError(payload?.error || "Usuário ou senha inválidos.");
        return;
      }

      if (!payload || !payload.user) {
        setError("Resposta inválida do servidor.");
        return;
      }

      props.onSuccess({
        user: payload.user,
        name: payload.name || payload.user,
        initial: payload.initial || (payload.name || payload.user).slice(0, 1).toUpperCase(),
      });
    } catch {
      setError("Não foi possível conectar ao servidor. Tente novamente.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="login-page">
      {/* Slanted catalog wall background — 100% local CSS, zero external requests */}
      <div class="login-wall" aria-hidden="true">
        <div class="login-wall__grid">
          <For each={POSTER_ROWS}>
            {(row) => (
              <div class={`login-wall__row ${row.offsetClass}`}>
                <For each={row.tiles}>
                  {(variant, idx) => (
                    <div class={`login-tile login-tile--${variant} ${idx() % 3 === 0 ? "login-tile--tall-art" : ""}`}>
                      <span class="login-tile__sheen" />
                      <span class="login-tile__frame">
                        <span class="login-tile__line" />
                        <span class="login-tile__line login-tile__line--short" />
                      </span>
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
        </div>
        <div class="login-wall__scrim" />
      </div>

      <header class="login-header">
        <div class="login-header__inner">
          <img src="/logo.svg" alt="SAMFLIX" class="brand-logo brand-logo--lg" />
        </div>
      </header>

      <main class="login-main">
        <section class="login-card" aria-labelledby="login-heading">
          <h1 id="login-heading" class="login-card__title">
            Entrar
          </h1>
          <p class="login-card__subtitle">Acesse o catálogo privado do SAMFLIX.</p>

          <Show when={error()}>
            <div class="login-error" role="alert">
              {error()}
            </div>
          </Show>

          <form class="login-form" onSubmit={handleSubmit} novalidate>
            <div class="login-field">
              <label for="login-username" class="login-field__label">
                Usuário
              </label>
              <input
                id="login-username"
                name="username"
                type="text"
                class="login-field__input focusable"
                value={username()}
                onInput={(e) => {
                  setUsername(e.currentTarget.value);
                  if (error()) setError("");
                }}
                placeholder="Seu usuário"
                autocomplete="username"
                autocapitalize="none"
                spellcheck={false}
                required
                disabled={submitting()}
              />
            </div>

            <div class="login-field">
              <label for="login-password" class="login-field__label">
                Senha
              </label>
              <div class="login-field__password">
                <input
                  id="login-password"
                  name="password"
                  type={showPassword() ? "text" : "password"}
                  class="login-field__input login-field__input--with-toggle focusable"
                  value={password()}
                  onInput={(e) => {
                    setPassword(e.currentTarget.value);
                    if (error()) setError("");
                  }}
                  placeholder="Digite sua senha"
                  autocomplete="current-password"
                  required
                  disabled={submitting()}
                />
                <button
                  type="button"
                  class="login-field__toggle focusable"
                  aria-label={showPassword() ? "Ocultar senha" : "Mostrar senha"}
                  aria-pressed={showPassword()}
                  onClick={() => setShowPassword((prev) => !prev)}
                  disabled={submitting()}
                >
                  <Show when={showPassword()} fallback={<EyeIcon size={18} />}>
                    <EyeOffIcon size={18} />
                  </Show>
                </button>
              </div>
            </div>

            <label class="login-remember">
              <input
                type="checkbox"
                class="login-remember__check focusable"
                checked={remember()}
                onChange={(e) => setRemember(e.currentTarget.checked)}
                disabled={submitting()}
              />
              <span>Lembrar de mim</span>
            </label>

            <button
              type="submit"
              class="login-submit focusable"
              disabled={submitting()}
            >
              {submitting() ? "Entrando..." : "Entrar"}
            </button>
          </form>

          <p class="login-card__foot">Sessão protegida por cookie HttpOnly.</p>
        </section>
      </main>
    </div>
  );
}
