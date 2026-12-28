import { Show, createSignal } from "solid-js";
import { EyeIcon, EyeOffIcon } from "./icons";

export type AuthUser = {
  user: string;
  name: string;
  initial: string;
  role?: "admin" | "user";
  isAdmin?: boolean;
};

type LoginScreenProps = {
  onSuccess: (user: AuthUser) => void;
};

export type LoginOutcome = { ok: true; user: AuthUser } | { ok: false; error: string };

/** Envia as credenciais ao worker e normaliza a resposta da sessão. */
export async function requestLogin(username: string, password: string, remember: boolean): Promise<LoginOutcome> {
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, remember }),
    });

    const payload = (await response.json().catch(() => null)) as
      | (AuthUser & { error?: string })
      | null;

    if (!response.ok) {
      if (response.status === 429) {
        const retryAfter = response.headers.get("Retry-After");
        return {
          ok: false,
          error:
            payload?.error ||
            (retryAfter
              ? `Muitas tentativas. Aguarde ${Math.ceil(Number(retryAfter) / 60)} minutos.`
              : "Muitas tentativas. Tente novamente mais tarde."),
        };
      }
      return { ok: false, error: payload?.error || "Usuário ou senha inválidos." };
    }

    if (!payload || !payload.user) {
      return { ok: false, error: "Resposta inválida do servidor." };
    }

    return {
      ok: true,
      user: {
        user: payload.user,
        name: payload.name || payload.user,
        initial: payload.initial || (payload.name || payload.user).slice(0, 1).toUpperCase(),
        role: payload.role === "admin" ? "admin" : "user",
        isAdmin: payload.isAdmin === true || payload.role === "admin",
      },
    };
  } catch {
    return { ok: false, error: "Não foi possível conectar ao servidor. Tente novamente." };
  }
}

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
      const result = await requestLogin(user, pass, remember());
      if (!result.ok) {
        setError(result.error);
        return;
      }
      props.onSuccess(result.user);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="login-page">
      {/* Real TMDB poster collage compiled into a local static asset */}
      <div class="login-wall" aria-hidden="true">
        <img
          src="/login-backdrop.webp"
          alt=""
          class="login-wall__image"
          width="1280"
          height="720"
          decoding="async"
          loading="eager"
          fetchpriority="high"
        />
        <div class="login-wall__scrim" />
      </div>

      <header class="login-header">
        <div class="login-header__inner">
          <img src="/logo.svg" alt="MSflix" class="brand-logo brand-logo--lg" width="500" height="199" />
        </div>
      </header>

      <main class="login-main">
        <section class="login-card" aria-labelledby="login-heading">
          <h1 id="login-heading" class="login-card__title">
            Entrar
          </h1>
          <p class="login-card__subtitle">Acesse o catálogo privado do MSflix.</p>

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
                placeholder="mateus"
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
        </section>
      </main>

      <Show when={submitting()}>
        <div class="login-loading" role="status" aria-live="polite" aria-label="Entrando">
          <img src="/logo.svg" alt="MSflix" class="login-loading__logo" width="500" height="199" />
          <span class="player-spinner player-spinner--lg" aria-hidden="true" />
        </div>
      </Show>
    </div>
  );
}
