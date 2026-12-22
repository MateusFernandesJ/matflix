import { For, Show, createSignal, onMount } from "solid-js";
import { ArrowBackIcon, CloseIcon, PlusIcon, RetryIcon } from "./icons";
import type { AuthUser } from "./login";

type AdminTab = "vps" | "costs" | "users" | "logs";

type AdminLog = {
  ts: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  ip: string | null;
  user: string | null;
  cache?: string | null;
};

type VpsMetrics = {
  host: string;
  uptime_seconds: number;
  cpu_load_1m: number;
  memory: { total_bytes: number; used_bytes: number; available_bytes: number };
  swap: { total_bytes: number; used_bytes: number };
  disk: { mount: string; total_bytes: number; used_bytes: number }[];
  services: { name: string; active: boolean; memory_bytes: number }[];
  tmp?: { path: string; used_bytes: number };
};

type CostItem = {
  name: string;
  monthly: number;
  source: string;
  note?: string;
};

type CostsResponse = {
  currency: string;
  items: CostItem[];
  total_monthly: number;
  updated_note?: string;
};

type AdminUser = {
  username: string;
  name: string;
  role: "admin" | "user";
  disabled: boolean;
  created_at: string | null;
  source: string;
  active_sessions: number;
};

type AdminSession = {
  id: string;
  token: string;
  user: string;
  name: string;
  role: "admin" | "user";
  ip: string | null;
  exp: number;
  created_at: number | null;
};

type AdminDashboardProps = {
  currentUser: AuthUser;
  onBack: () => void;
  onUnauthorized: () => void;
};

const formatBytes = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let num = value;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  return `${num >= 10 || idx === 0 ? num.toFixed(0) : num.toFixed(1)} ${units[idx]}`;
};

const formatUptime = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
};

const formatCurrency = (value: number, currency: string) => {
  try {
    return new Intl.NumberFormat("pt-BR", {
      style: "currency",
      currency: currency || "USD",
    }).format(value);
  } catch {
    return `${currency || "USD"} ${value.toFixed(2)}`;
  }
};

const formatDate = (value: string | number | null) => {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const ratioPct = (used: number, total: number) => {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(1, used / total));
};

function cachePillClass(value: string | null | undefined): string {
  const v = String(value || "").toUpperCase();
  if (v === "HIT" || v === "FILL") return "admin-pill--ok";
  if (v === "PARTIAL") return "admin-pill--warn";
  if (v === "MISS" || v === "BYPASS") return "admin-pill--neutral";
  return "admin-pill--neutral";
}

export function AdminDashboard(props: AdminDashboardProps) {
  const [tab, setTab] = createSignal<AdminTab>("vps");

  // VPS state
  const [vps, setVps] = createSignal<VpsMetrics | null>(null);
  const [vpsLoading, setVpsLoading] = createSignal(false);
  const [vpsError, setVpsError] = createSignal("");

  // Costs state
  const [costs, setCosts] = createSignal<CostsResponse | null>(null);
  const [costsLoading, setCostsLoading] = createSignal(false);
  const [costsError, setCostsError] = createSignal("");

  // Users & sessions state
  const [users, setUsers] = createSignal<AdminUser[]>([]);
  const [sessions, setSessions] = createSignal<AdminSession[]>([]);
  const [usersLoading, setUsersLoading] = createSignal(false);
  const [usersError, setUsersError] = createSignal("");
  const [usersNotice, setUsersNotice] = createSignal("");

  // Logs state
  const [logs, setLogs] = createSignal<AdminLog[]>([]);
  const [logsLoading, setLogsLoading] = createSignal(false);
  const [logsError, setLogsError] = createSignal("");
  const [logsFilter, setLogsFilter] = createSignal<"all" | "errors">("all");

  // Create user modal state
  const [createOpen, setCreateOpen] = createSignal(false);
  const [newUsername, setNewUsername] = createSignal("");
  const [newName, setNewName] = createSignal("");
  const [newPassword, setNewPassword] = createSignal("");
  const [newRole, setNewRole] = createSignal<"user" | "admin">("user");
  const [createError, setCreateError] = createSignal("");
  const [creating, setCreating] = createSignal(false);

  const fetchJson = async <T,>(url: string, init?: RequestInit): Promise<T | null> => {
    const res = await fetch(url, { credentials: "same-origin", ...init });
    if (res.status === 401) {
      props.onUnauthorized();
      return null;
    }
    const payload = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      throw new Error(payload?.error || `Erro ${res.status}`);
    }
    return payload;
  };

  const loadVps = async () => {
    setVpsLoading(true);
    setVpsError("");
    try {
      const data = await fetchJson<VpsMetrics>("/api/admin/metrics/vps");
      if (data) setVps(data);
    } catch (err) {
      setVpsError(err instanceof Error ? err.message : "Falha ao carregar métricas da VPS.");
    } finally {
      setVpsLoading(false);
    }
  };

  const loadCosts = async () => {
    setCostsLoading(true);
    setCostsError("");
    try {
      const data = await fetchJson<CostsResponse>("/api/admin/metrics/costs");
      if (data) setCosts(data);
    } catch (err) {
      setCostsError(err instanceof Error ? err.message : "Falha ao carregar custos.");
    } finally {
      setCostsLoading(false);
    }
  };

  const loadUsers = async () => {
    setUsersLoading(true);
    setUsersError("");
    try {
      const [uData, sData] = await Promise.all([
        fetchJson<{ users: AdminUser[] }>("/api/admin/users"),
        fetchJson<{ sessions: AdminSession[] }>("/api/admin/sessions"),
      ]);
      if (uData) setUsers(uData.users || []);
      if (sData) setSessions(sData.sessions || []);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : "Falha ao carregar usuários e sessões.");
    } finally {
      setUsersLoading(false);
    }
  };

  const loadLogs = async () => {
    setLogsLoading(true);
    setLogsError("");
    try {
      const data = await fetchJson<{ logs: AdminLog[] }>("/api/admin/logs");
      if (data) setLogs(data.logs || []);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : "Falha ao carregar logs.");
    } finally {
      setLogsLoading(false);
    }
  };

  const clearLogs = async () => {
    setLogsError("");
    try {
      const data = await fetchJson<{ ok: boolean }>("/api/admin/logs", { method: "DELETE" });
      if (data) {
        setLogs([]);
      }
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : "Falha ao limpar logs.");
    }
  };

  const refreshActiveTab = () => {
    if (tab() === "vps") void loadVps();
    else if (tab() === "costs") void loadCosts();
    else if (tab() === "users") void loadUsers();
    else void loadLogs();
  };

  const switchTab = (next: AdminTab) => {
    setTab(next);
    if (next === "vps" && !vps()) void loadVps();
    if (next === "costs" && !costs()) void loadCosts();
    if (next === "users" && users().length === 0) void loadUsers();
    if (next === "logs" && logs().length === 0) void loadLogs();
  };

  const handleTabKeyDown = (event: KeyboardEvent) => {
    const order: AdminTab[] = ["vps", "costs", "users", "logs"];
    const idx = order.indexOf(tab());
    if (event.key === "ArrowRight") {
      event.preventDefault();
      switchTab(order[(idx + 1) % order.length]);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      switchTab(order[(idx - 1 + order.length) % order.length]);
    }
  };

  const handleCreateUser = async (event: SubmitEvent) => {
    event.preventDefault();
    setCreateError("");
    setCreating(true);
    try {
      const data = await fetchJson<{ user: AdminUser }>("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: newUsername().trim(),
          name: newName().trim(),
          password: newPassword(),
          role: newRole(),
        }),
      });
      if (data) {
        setCreateOpen(false);
        setNewUsername("");
        setNewName("");
        setNewPassword("");
        setNewRole("user");
        setUsersNotice(`Usuário @${data.user.username} criado com sucesso.`);
        void loadUsers();
      }
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Não foi possível criar usuário.");
    } finally {
      setCreating(false);
    }
  };

  const handleDisableUser = async (username: string) => {
    setUsersError("");
    setUsersNotice("");
    try {
      const data = await fetchJson<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(username)}`, {
        method: "DELETE",
      });
      if (data) {
        setUsersNotice(`Usuário @${username} desativado e sessões encerradas.`);
        void loadUsers();
      }
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : "Falha ao desativar usuário.");
    }
  };

  const handleRevokeSession = async (token: string, user: string) => {
    setUsersError("");
    setUsersNotice("");
    try {
      const data = await fetchJson<{ ok: boolean }>(`/api/admin/sessions/${encodeURIComponent(token)}`, {
        method: "DELETE",
      });
      if (data) {
        setUsersNotice(`Sessão de @${user} revogada.`);
        void loadUsers();
      }
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : "Falha ao revogar sessão.");
    }
  };

  onMount(() => {
    void loadVps();
    void loadCosts();
    void loadUsers();
  });

  const activeServicesCount = () => vps()?.services?.filter((s) => s.active).length ?? 0;

  return (
    <div class="admin-page">
      <header class="topbar topbar--scrolled">
        <div class="topbar-left">
          <button
            type="button"
            class="brand-btn focusable"
            onClick={props.onBack}
            aria-label="Voltar ao catálogo SAMFLIX"
          >
            <img src="/logo.svg" alt="SAMFLIX" class="brand-logo" />
          </button>
          <span class="admin-head-title">Painel Admin</span>
        </div>

        <div class="topbar-actions">
          <button
            type="button"
            class="btn btn--secondary btn--sm focusable"
            onClick={props.onBack}
          >
            <ArrowBackIcon size={16} />
            <span>Catálogo</span>
          </button>
          <span class="profile-avatar" aria-label={`Admin ${props.currentUser.name}`}>
            {props.currentUser.initial}
          </span>
        </div>
      </header>

      <main class="admin-main">
        <div class="admin-intro">
          <div>
            <h1 class="admin-title">Administração</h1>
            <p class="admin-subtitle">Infraestrutura, custos mensais e controle de contas.</p>
          </div>
          <div class="admin-intro__actions">
            <button
              type="button"
              class="btn btn--secondary btn--sm focusable"
              onClick={refreshActiveTab}
              disabled={vpsLoading() || costsLoading() || usersLoading()}
            >
              <RetryIcon size={16} />
              <span>Atualizar</span>
            </button>
            <Show when={tab() === "users"}>
              <button
                type="button"
                class="btn btn--red btn--sm focusable"
                onClick={() => {
                  setCreateError("");
                  setCreateOpen(true);
                }}
              >
                <PlusIcon size={16} />
                <span>Novo usuário</span>
              </button>
            </Show>
          </div>
        </div>

        <nav
          class="admin-tabs"
          role="tablist"
          aria-label="Seções administrativas"
          onKeyDown={handleTabKeyDown}
        >
          <button
            type="button"
            role="tab"
            id="tab-vps"
            aria-selected={tab() === "vps"}
            aria-controls="panel-vps"
            class={`chip focusable ${tab() === "vps" ? "admin-tab--active" : ""}`}
            onClick={() => switchTab("vps")}
          >
            VPS
          </button>
          <button
            type="button"
            role="tab"
            id="tab-costs"
            aria-selected={tab() === "costs"}
            aria-controls="panel-costs"
            class={`chip focusable ${tab() === "costs" ? "admin-tab--active" : ""}`}
            onClick={() => switchTab("costs")}
          >
            Custos
          </button>
          <button
            type="button"
            role="tab"
            id="tab-users"
            aria-selected={tab() === "users"}
            aria-controls="panel-users"
            class={`chip focusable ${tab() === "users" ? "admin-tab--active" : ""}`}
            onClick={() => switchTab("users")}
          >
            Usuários
          </button>
          <button
            type="button"
            role="tab"
            id="tab-logs"
            aria-selected={tab() === "logs"}
            aria-controls="panel-logs"
            class={`chip focusable ${tab() === "logs" ? "admin-tab--active" : ""}`}
            onClick={() => switchTab("logs")}
          >
            Logs
          </button>
        </nav>

        {/* ========================
            TAB 1: VPS
            ======================== */}
        <Show when={tab() === "vps"}>
          <section id="panel-vps" role="tabpanel" aria-labelledby="tab-vps" class="admin-panel">
            <Show when={vpsError()}>
              <div class="inline-banner admin-banner">
                <p>{vpsError()}</p>
                <button type="button" class="btn btn--secondary btn--sm focusable" onClick={loadVps}>
                  Tentar novamente
                </button>
              </div>
            </Show>

            <Show when={vpsLoading() && !vps()}>
              <p class="admin-empty">Carregando métricas da VPS...</p>
            </Show>

            <Show when={vps()}>
              {(m) => {
                const memRatio = () => ratioPct(m().memory.used_bytes, m().memory.total_bytes);
                const swapRatio = () => ratioPct(m().swap.used_bytes, m().swap.total_bytes);
                const rootDisk = () => m().disk?.[0] || { mount: "/", total_bytes: 0, used_bytes: 0 };
                const diskRatio = () => ratioPct(rootDisk().used_bytes, rootDisk().total_bytes);

                return (
                  <>
                    <div class="admin-grid">
                      <article class="admin-stat">
                        <span class="admin-stat__label">CPU load (1m)</span>
                        <strong class="admin-stat__value">{m().cpu_load_1m.toFixed(2)}</strong>
                        <span class="admin-stat__meta">Host {m().host || "kora"}</span>
                      </article>

                      <article class="admin-stat">
                        <span class="admin-stat__label">Memória RAM</span>
                        <strong class="admin-stat__value">{Math.round(memRatio() * 100)}%</strong>
                        <span class="admin-stat__meta">
                          {formatBytes(m().memory.used_bytes)} de {formatBytes(m().memory.total_bytes)}
                        </span>
                        <div class="admin-bar" aria-hidden="true">
                          <span class="admin-bar__fill" style={{ transform: `scaleX(${memRatio()})` }} />
                        </div>
                      </article>

                      <article class="admin-stat">
                        <span class="admin-stat__label">Disco ({rootDisk().mount})</span>
                        <strong class="admin-stat__value">{Math.round(diskRatio() * 100)}%</strong>
                        <span class="admin-stat__meta">
                          {formatBytes(rootDisk().used_bytes)} de {formatBytes(rootDisk().total_bytes)}
                        </span>
                        <div class="admin-bar" aria-hidden="true">
                          <span class="admin-bar__fill" style={{ transform: `scaleX(${diskRatio()})` }} />
                        </div>
                      </article>

                      <article class="admin-stat">
                        <span class="admin-stat__label">Swap</span>
                        <strong class="admin-stat__value">
                          {m().swap.total_bytes > 0 ? `${Math.round(swapRatio() * 100)}%` : "0%"}
                        </strong>
                        <span class="admin-stat__meta">
                          {formatBytes(m().swap.used_bytes)} de {formatBytes(m().swap.total_bytes)}
                        </span>
                        <div class="admin-bar" aria-hidden="true">
                          <span class="admin-bar__fill" style={{ transform: `scaleX(${swapRatio()})` }} />
                        </div>
                      </article>

                      <article class="admin-stat">
                        <span class="admin-stat__label">Uptime</span>
                        <strong class="admin-stat__value">{formatUptime(m().uptime_seconds)}</strong>
                        <span class="admin-stat__meta">
                          {activeServicesCount()} de {m().services.length} serviços ativos
                        </span>
                      </article>

                      <Show when={m().tmp}>
                        {(tmp) => (
                          <article class="admin-stat">
                            <span class="admin-stat__label">Temporários</span>
                            <strong class="admin-stat__value">{formatBytes(tmp().used_bytes)}</strong>
                            <span class="admin-stat__meta admin-mono">{tmp().path}</span>
                          </article>
                        )}
                      </Show>
                    </div>

                    <div class="admin-section">
                      <h2 class="admin-section__title">Serviços</h2>
                      <div class="admin-table-wrap">
                        <table class="admin-table">
                          <thead>
                            <tr>
                              <th>Serviço</th>
                              <th>Status</th>
                              <th class="admin-table__num">Memória</th>
                            </tr>
                          </thead>
                          <tbody>
                            <For each={m().services}>
                              {(svc) => (
                                <tr>
                                  <td class="admin-mono">{svc.name}</td>
                                  <td>
                                    <span class={`admin-pill ${svc.active ? "admin-pill--ok" : "admin-pill--bad"}`}>
                                      {svc.active ? "Ativo" : "Inativo"}
                                    </span>
                                  </td>
                                  <td class="admin-table__num admin-mono">
                                    {svc.memory_bytes > 0 ? formatBytes(svc.memory_bytes) : "—"}
                                  </td>
                                </tr>
                              )}
                            </For>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </>
                );
              }}
            </Show>
          </section>
        </Show>

        {/* ========================
            TAB 2: CUSTOS
            ======================== */}
        <Show when={tab() === "costs"}>
          <section id="panel-costs" role="tabpanel" aria-labelledby="tab-costs" class="admin-panel">
            <Show when={costsError()}>
              <div class="inline-banner admin-banner">
                <p>{costsError()}</p>
              </div>
            </Show>

            <Show when={costsLoading() && !costs()}>
              <p class="admin-empty">Carregando custos...</p>
            </Show>

            <Show when={costs()}>
              {(c) => (
                <>
                  <div class="admin-section">
                    <div class="admin-costs-head">
                      <div>
                        <span class="admin-stat__label">Total mensal estimado</span>
                        <strong class="admin-stat__value admin-stat__value--lg">
                          {formatCurrency(c().total_monthly, c().currency)}
                        </strong>
                      </div>
                      <span class="admin-pill admin-pill--neutral">{c().currency}</span>
                    </div>

                    <div class="admin-table-wrap">
                      <table class="admin-table">
                        <thead>
                          <tr>
                            <th>Serviço</th>
                            <th>Origem</th>
                            <th>Observação</th>
                            <th class="admin-table__num">Mensal</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={c().items}>
                            {(item) => (
                              <tr>
                                <td>{item.name}</td>
                                <td>
                                  <span class="admin-pill admin-pill--neutral">{item.source}</span>
                                </td>
                                <td class="admin-muted">{item.note || "—"}</td>
                                <td class="admin-table__num admin-mono">
                                  {formatCurrency(item.monthly, c().currency)}
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                        <tfoot>
                          <tr>
                            <td colSpan={3}>Total mensal</td>
                            <td class="admin-table__num admin-mono">
                              {formatCurrency(c().total_monthly, c().currency)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>

                    <p class="admin-note">
                      {c().updated_note || "Valores manuais; atualize as variáveis de ambiente do Worker."}
                    </p>
                  </div>
                </>
              )}
            </Show>
          </section>
        </Show>

        {/* ========================
            TAB 3: USUÁRIOS E SESSÕES
            ======================== */}
        <Show when={tab() === "users"}>
          <section id="panel-users" role="tabpanel" aria-labelledby="tab-users" class="admin-panel">
            <Show when={usersError()}>
              <div class="inline-banner admin-banner">
                <p>{usersError()}</p>
              </div>
            </Show>

            <Show when={usersNotice()}>
              <div class="inline-banner admin-banner admin-banner--ok">
                <p>{usersNotice()}</p>
              </div>
            </Show>

            <Show when={usersLoading() && users().length === 0}>
              <p class="admin-empty">Carregando usuários...</p>
            </Show>

            <div class="admin-section">
              <h2 class="admin-section__title">Usuários</h2>
              <div class="admin-table-wrap">
                <table class="admin-table">
                  <thead>
                    <tr>
                      <th>Usuário</th>
                      <th>Nome</th>
                      <th>Papel</th>
                      <th>Status</th>
                      <th class="admin-table__num">Sessões</th>
                      <th class="admin-table__num">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={users()}>
                      {(u) => (
                        <tr>
                          <td class="admin-mono">@{u.username}</td>
                          <td>{u.name}</td>
                          <td>
                            <span class={`admin-pill ${u.role === "admin" ? "admin-pill--warn" : "admin-pill--neutral"}`}>
                              {u.role === "admin" ? "Admin" : "Usuário"}
                            </span>
                          </td>
                          <td>
                            <span class={`admin-pill ${u.disabled ? "admin-pill--bad" : "admin-pill--ok"}`}>
                              {u.disabled ? "Desativado" : "Ativo"}
                            </span>
                          </td>
                          <td class="admin-table__num admin-mono">{u.active_sessions}</td>
                          <td class="admin-table__num">
                            <Show
                              when={
                                !u.disabled &&
                                u.username.toLowerCase() !== props.currentUser.user.toLowerCase()
                              }
                              fallback={<span class="admin-muted">—</span>}
                            >
                              <button
                                type="button"
                                class="btn btn--secondary btn--sm focusable"
                                onClick={() => handleDisableUser(u.username)}
                              >
                                Desativar
                              </button>
                            </Show>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>

            <div class="admin-section">
              <h2 class="admin-section__title">Sessões ativas ({sessions().length})</h2>
              <Show
                when={sessions().length > 0}
                fallback={<p class="admin-empty">Nenhuma sessão ativa no momento.</p>}
              >
                <div class="admin-table-wrap">
                  <table class="admin-table">
                    <thead>
                      <tr>
                        <th>Usuário</th>
                        <th>IP</th>
                        <th>Expira em</th>
                        <th class="admin-table__num">Ações</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={sessions()}>
                        {(s) => (
                          <tr>
                            <td class="admin-mono">@{s.user}</td>
                            <td class="admin-mono admin-muted">{s.ip || "—"}</td>
                            <td class="admin-mono admin-muted">{formatDate(s.exp)}</td>
                            <td class="admin-table__num">
                              <button
                                type="button"
                                class="btn btn--secondary btn--sm focusable"
                                onClick={() => handleRevokeSession(s.token, s.user)}
                              >
                                Revogar
                              </button>
                            </td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </div>
          </section>
        </Show>

        {/* ========================
            TAB 4: LOGS
            ======================== */}
        <Show when={tab() === "logs"}>
          <section id="panel-logs" role="tabpanel" aria-labelledby="tab-logs" class="admin-panel">
            <Show when={logsError()}>
              <div class="inline-banner admin-banner">
                <p>{logsError()}</p>
              </div>
            </Show>

            <div class="admin-section">
              <div class="admin-costs-head">
                <div>
                  <h2 class="admin-section__title">Logs de acesso e erros</h2>
                  <p class="admin-muted">Últimas 500 requisições à API.</p>
                </div>
                <div class="admin-intro__actions">
                  <select
                    class="admin-select focusable"
                    value={logsFilter()}
                    onChange={(e) => setLogsFilter(e.currentTarget.value === "errors" ? "errors" : "all")}
                  >
                    <option value="all">Todos</option>
                    <option value="errors">Somente erros (400+)</option>
                  </select>
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm focusable"
                    onClick={() => void loadLogs()}
                    disabled={logsLoading()}
                  >
                    <RetryIcon size={16} />
                    <span>Atualizar</span>
                  </button>
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm focusable"
                    onClick={() => void clearLogs()}
                    disabled={logsLoading() || logs().length === 0}
                  >
                    Limpar
                  </button>
                </div>
              </div>

              <Show when={logsLoading() && logs().length === 0}>
                <p class="admin-empty">Carregando logs...</p>
              </Show>

              <Show
                when={
                  (logsFilter() === "errors"
                    ? logs().filter((l) => l.status >= 400)
                    : logs()
                  ).length > 0
                }
                fallback={<p class="admin-empty">Nenhum log registrado.</p>}
              >
                <div class="admin-table-wrap">
                  <table class="admin-table">
                    <thead>
                      <tr>
                        <th>Quando</th>
                        <th>Método</th>
                        <th>Caminho</th>
                        <th>Status</th>
                        <th>Cache</th>
                        <th class="admin-table__num">ms</th>
                        <th>Usuário</th>
                        <th>IP</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For
                        each={
                          logsFilter() === "errors"
                            ? logs().filter((l) => l.status >= 400)
                            : logs()
                        }
                      >
                        {(l) => (
                          <tr>
                            <td class="admin-mono admin-muted">{formatDate(l.ts)}</td>
                            <td class="admin-mono">{l.method}</td>
                            <td class="admin-mono admin-muted" style={{ "max-width": "260px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
                              {l.path}
                            </td>
                            <td>
                              <span class={`admin-pill ${l.status >= 400 ? "admin-pill--bad" : "admin-pill--ok"}`}>
                                {l.status}
                              </span>
                            </td>
                            <td>
                              <span class={`admin-pill ${cachePillClass(l.cache)}`}>
                                {l.cache || "—"}
                              </span>
                            </td>
                            <td class="admin-table__num admin-mono">{l.duration_ms}</td>
                            <td class="admin-mono">{l.user ? `@${l.user}` : "—"}</td>
                            <td class="admin-mono admin-muted">{l.ip || "—"}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </div>
          </section>
        </Show>
      </main>

      {/* Create User Modal */}
      <Show when={createOpen()}>
        <div class="modal-backdrop" onClick={() => setCreateOpen(false)}>
          <div
            class="modal-card"
            role="dialog"
            aria-label="Novo usuário"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-head">
              <h2>Novo usuário</h2>
              <button
                type="button"
                class="icon-btn focusable"
                aria-label="Fechar"
                onClick={() => setCreateOpen(false)}
              >
                <CloseIcon size={20} />
              </button>
            </div>

            <Show when={createError()}>
              <div class="inline-banner admin-banner">
                <p>{createError()}</p>
              </div>
            </Show>

            <form class="settings-form" onSubmit={handleCreateUser}>
              <label>
                Usuário
                <input
                  type="text"
                  value={newUsername()}
                  placeholder="ex.: maria"
                  autocomplete="off"
                  required
                  minLength={3}
                  maxLength={40}
                  onInput={(e) => setNewUsername(e.currentTarget.value)}
                />
              </label>
              <label>
                Nome exibido
                <input
                  type="text"
                  value={newName()}
                  placeholder="ex.: Maria Silva"
                  maxLength={80}
                  onInput={(e) => setNewName(e.currentTarget.value)}
                />
              </label>
              <label>
                Senha
                <input
                  type="password"
                  value={newPassword()}
                  placeholder="Mínimo 6 caracteres"
                  autocomplete="new-password"
                  required
                  minLength={6}
                  maxLength={200}
                  onInput={(e) => setNewPassword(e.currentTarget.value)}
                />
              </label>
              <label>
                Papel
                <select
                  class="admin-select focusable"
                  value={newRole()}
                  onChange={(e) => setNewRole(e.currentTarget.value === "admin" ? "admin" : "user")}
                >
                  <option value="user">Usuário</option>
                  <option value="admin">Admin</option>
                </select>
              </label>

              <div class="settings-actions">
                <button
                  type="button"
                  class="btn btn--secondary btn--sm focusable"
                  onClick={() => setCreateOpen(false)}
                  disabled={creating()}
                >
                  Cancelar
                </button>
                <button type="submit" class="btn btn--red btn--sm focusable" disabled={creating()}>
                  {creating() ? "Criando..." : "Criar usuário"}
                </button>
              </div>
            </form>
          </div>
        </div>
      </Show>
    </div>
  );
}
