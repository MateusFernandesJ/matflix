import { Show, createSignal } from "solid-js";
import { EyeIcon, EyeOffIcon } from "../icons";
import { requestLogin, type AuthUser } from "../login";
import "./mobile.css";

export default function MobileLogin(props: { onSuccess: (user: AuthUser) => void }) {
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
    <div class="m-login">
      <div class="m-login__wall" aria-hidden="true">
        <img
          src="/login-backdrop.webp"
          alt=""
          width="1280"
          height="720"
          decoding="async"
          loading="eager"
          fetchpriority="high"
        />
        <div class="m-login__scrim" />
      </div>

      <header class="m-login__head">
        <img src="/logo.svg" alt="MSflix" width="500" height="170" />
      </header>

      <main class="m-login__main">
        <section class="m-login__card" aria-labelledby="m-login-heading">
          <h1 id="m-login-heading" class="m-login__title">Entrar</h1>
          <p class="m-login__subtitle">Acesse o catálogo privado do MSflix.</p>

          <Show when={error()}>
            <div class="m-login__error" role="alert">{error()}</div>
          </Show>

          <form class="m-login__form" onSubmit={handleSubmit} novalidate>
            <div class="m-login__field">
              <label for="m-login-username" class="m-login__label">Usuário</label>
              <input
                id="m-login-username"
                name="username"
                type="text"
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

            <div class="m-login__field">
              <label for="m-login-password" class="m-login__label">Senha</label>
              <div class="m-login__pass">
                <input
                  id="m-login-password"
                  name="password"
                  type={showPassword() ? "text" : "password"}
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
                  class="m-login__toggle"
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

            <label class="m-login__remember">
              <input
                type="checkbox"
                checked={remember()}
                onChange={(e) => setRemember(e.currentTarget.checked)}
                disabled={submitting()}
              />
              <span>Lembrar de mim</span>
            </label>

            <button type="submit" class="m-login__submit" disabled={submitting()}>
              {submitting() ? "Entrando..." : "Entrar"}
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
