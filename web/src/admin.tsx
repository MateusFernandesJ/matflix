import "./styles/admin.css";
import { For, Show, createMemo, createSignal, onMount } from "solid-js";
import { ArrowBackIcon, CloseIcon, PlusIcon, RetryIcon } from "./icons";
import type { AuthUser } from "./login";

type AdminTab = "vps" | "costs" | "users" | "logs";

type AdminLog = {
  ts: string | number;
  level?: string;
  event?: string;
  provider?: string | null;
  detail?: string | null;
  user_hash?: string | null;
  content_type?: string | null;
  title?: string | null;
  tmdb_id?: number | null;
  season?: number | null;
  episode?: number | null;
  query?: string | null;
  result_count?: number | null;
  duration_ms?: number | null;
  // Kept for compatibility with older access-log payloads.
  method?: string;
  path?: string;
  status?: number;
  ip: string | null;
  user: string | null;
  cache?: string | null;
};

type LogFilters = {
  users?: string[];
  events?: string[];
  providers?: string[];
  content_types?: string[];
  levels?: string[];
};

type LogColumn = "time" | "level" | "event" | "content" | "provider" | "user" | "query" | "duration";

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
  status: "active" | "disabled";
  disabled: boolean;
  created_at: string | null;
  updated_at: string | null;
  last_login_at: string | null;
  active_sessions: number;
};

type AdminSession = {
  public_id: string;
  user: string;
  name: string;
  role: "admin" | "user";
  ip: string | null;
  user_agent: string | null;
  created_at: number | null;
  expires_at: number | null;
  last_seen_at: number | null;
};

type ConfirmAction =
  | { kind: "toggle-status"; user: AdminUser; nextStatus: "active" | "disabled" }
  | { kind: "revoke-all-sessions"; user: AdminUser }
  | { kind: "revoke-session"; session: AdminSession }
  | { kind: "delete-user"; user: AdminUser };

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
  const [logUser, setLogUser] = createSignal("");
  const [logEvent, setLogEvent] = createSignal("");
  const [logProvider, setLogProvider] = createSignal("");
  const [logContentType, setLogContentType] = createSignal("");
  const [logLevel, setLogLevel] = createSignal("");
  const [logSearch, setLogSearch] = createSignal("");
  const [logOptions, setLogOptions] = createSignal<LogFilters>({});
  const [logColumns, setLogColumns] = createSignal<Record<LogColumn, boolean>>({
    time: true, level: true, event: true, content: true, provider: true, user: true, query: true, duration: true,
  });

  const filteredLogs = createMemo(() => {
    const search = logSearch().trim().toLowerCase();
    return logs().filter((l) => {
      if (logsFilter() === "errors" && !((l.status || 0) >= 400 || l.level === "error" || l.level === "warn")) return false;
      if (logUser() && (l.user || "") !== logUser()) return false;
      if (logEvent() && (l.event || "") !== logEvent()) return false;
      if (logProvider() && (l.provider || "") !== logProvider()) return false;
      if (logContentType() && (l.content_type || "") !== logContentType()) return false;
      if (logLevel() && (l.level || "info") !== logLevel()) return false;
      if (search) {
        const haystack = [l.event, l.provider, l.content_type, l.title, l.user, l.query, l.detail, l.path, l.method]
          .filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
  });

  // Create user modal state
  const [createOpen, setCreateOpen] = createSignal(false);
  const [newUsername, setNewUsername] = createSignal("");
  const [newName, setNewName] = createSignal("");
  const [newPassword, setNewPassword] = createSignal("");
  const [newRole, setNewRole] = createSignal<"user" | "admin">("user");
  const [createError, setCreateError] = createSignal("");
  const [creating, setCreating] = createSignal(false);

  // Edit user modal state
  const [editUser, setEditUser] = createSignal<AdminUser | null>(null);
  const [editName, setEditName] = createSignal("");
  const [editRole, setEditRole] = createSignal<"user" | "admin">("user");
  const [editStatus, setEditStatus] = createSignal<"active" | "disabled">("active");
  const [editError, setEditError] = createSignal("");
  const [editing, setEditing] = createSignal(false);

  // Change password modal state
  const [passwordUser, setPasswordUser] = createSignal<AdminUser | null>(null);
  const [nextPassword, setNextPassword] = createSignal("");
  const [nextPasswordConfirm, setNextPasswordConfirm] = createSignal("");
  const [passwordError, setPasswordError] = createSignal("");
  const [changingPassword, setChangingPassword] = createSignal(false);

  // Destructive / session confirmation modal state
  const [confirmAction, setConfirmAction] = createSignal<ConfirmAction | null>(null);
  const [confirmUsernameInput, setConfirmUsernameInput] = createSignal("");
  const [confirmAdminPassword, setConfirmAdminPassword] = createSignal("");
  const [confirmError, setConfirmError] = createSignal("");
  const [confirming, setConfirming] = createSignal(false);

  const isSelf = (username: string) =>
    username.toLowerCase() === props.currentUser.user.toLowerCase();

  const isLastActiveAdmin = (user: AdminUser) =>
    user.role === "admin" &&
    user.status === "active" &&
    users().filter((item) => item.role === "admin" && item.status === "active").length <= 1;

  const formatSessionCount = (count: number) =>
    count === 1 ? "1 sessão encerrada" : `${count} sessões encerradas`;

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
      const data = await fetchJson<{ logs: AdminLog[]; filters?: LogFilters }>("/api/admin/logs?limit=500");
      if (data) {
        setLogs(data.logs || []);
        setLogOptions(data.filters || {});
      }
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

  const clearLogFilters = () => {
    setLogsFilter("all");
    setLogUser("");
    setLogEvent("");
    setLogProvider("");
    setLogContentType("");
    setLogLevel("");
    setLogSearch("");
  };

  const toggleLogColumn = (column: LogColumn) => {
    setLogColumns((current) => ({ ...current, [column]: !current[column] }));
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
    setUsersNotice("");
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

  const openEditModal = (user: AdminUser) => {
    setEditUser(user);
    setEditName(user.name);
    setEditRole(user.role);
    setEditStatus(user.status);
    setEditError("");
  };

  const handleEditUser = async (event: SubmitEvent) => {
    event.preventDefault();
    const target = editUser();
    if (!target) return;
    setEditError("");
    setUsersNotice("");
    setEditing(true);
    try {
      const data = await fetchJson<{ ok: boolean; user: AdminUser; revoked_sessions?: number }>(
        `/api/admin/users/${encodeURIComponent(target.username)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: editName().trim(),
            role: editRole(),
            status: editStatus(),
          }),
        },
      );
      if (data) {
        const revoked = Number(data.revoked_sessions || 0);
        const suffix = revoked > 0 ? ` (${formatSessionCount(revoked)}).` : ".";
        setEditUser(null);
        setUsersNotice(`Usuário @${data.user.username} atualizado${suffix}`);
        void loadUsers();
      }
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Falha ao atualizar usuário.");
    } finally {
      setEditing(false);
    }
  };

  const openPasswordModal = (user: AdminUser) => {
    setPasswordUser(user);
    setNextPassword("");
    setNextPasswordConfirm("");
    setPasswordError("");
  };

  const handleChangePassword = async (event: SubmitEvent) => {
    event.preventDefault();
    const target = passwordUser();
    if (!target) return;
    if (nextPassword() !== nextPasswordConfirm()) {
      setPasswordError("As senhas não conferem.");
      return;
    }
    setPasswordError("");
    setUsersNotice("");
    setChangingPassword(true);
    try {
      const data = await fetchJson<{ ok: boolean; revoked_sessions?: number }>(
        `/api/admin/users/${encodeURIComponent(target.username)}/password`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: nextPassword() }),
        },
      );
      if (data) {
        const revoked = Number(data.revoked_sessions || 0);
        setPasswordUser(null);
        setNextPassword("");
        setNextPasswordConfirm("");
        setUsersNotice(`Senha de @${target.username} atualizada (${formatSessionCount(revoked)}).`);
        void loadUsers();
      }
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : "Falha ao alterar senha.");
    } finally {
      setChangingPassword(false);
    }
  };

  const openConfirmModal = (action: ConfirmAction) => {
    setConfirmAction(action);
    setConfirmUsernameInput("");
    setConfirmAdminPassword("");
    setConfirmError("");
  };

  const handleConfirmAction = async (event: SubmitEvent) => {
    event.preventDefault();
    const action = confirmAction();
    if (!action) return;
    setConfirmError("");
    setUsersError("");
    setUsersNotice("");
    setConfirming(true);

    try {
      if (action.kind === "toggle-status") {
        const data = await fetchJson<{ ok: boolean; user: AdminUser; revoked_sessions?: number }>(
          `/api/admin/users/${encodeURIComponent(action.user.username)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: action.nextStatus }),
          },
        );
        if (data) {
          const revoked = Number(data.revoked_sessions || 0);
          setConfirmAction(null);
          setUsersNotice(
            action.nextStatus === "disabled"
              ? `Usuário @${action.user.username} desativado (${formatSessionCount(revoked)}).`
              : `Usuário @${action.user.username} reativado com sucesso.`,
          );
          void loadUsers();
        }
      } else if (action.kind === "revoke-all-sessions") {
        const data = await fetchJson<{ ok: boolean; revoked_sessions?: number }>(
          `/api/admin/users/${encodeURIComponent(action.user.username)}/sessions/revoke-all`,
          { method: "POST" },
        );
        if (data) {
          const revoked = Number(data.revoked_sessions || 0);
          setConfirmAction(null);
          setUsersNotice(`Sessões de @${action.user.username} encerradas (${formatSessionCount(revoked)}).`);
          void loadUsers();
        }
      } else if (action.kind === "revoke-session") {
        const data = await fetchJson<{ ok: boolean; revoked_sessions?: number }>(
          `/api/admin/sessions/${encodeURIComponent(action.session.public_id)}`,
          { method: "DELETE" },
        );
        if (data) {
          const revoked = Number(data.revoked_sessions ?? 1);
          setConfirmAction(null);
          setUsersNotice(
            `Sessão ${action.session.public_id.slice(0, 8)} de @${action.session.user} encerrada (${formatSessionCount(revoked)}).`,
          );
          void loadUsers();
        }
      } else if (action.kind === "delete-user") {
        const typed = confirmUsernameInput().trim().toLowerCase();
        if (typed !== action.user.username.toLowerCase()) {
          setConfirmError(`Digite "${action.user.username}" para confirmar a exclusão.`);
          setConfirming(false);
          return;
        }
        if (!confirmAdminPassword()) {
          setConfirmError("Informe sua senha de administrador para confirmar.");
          setConfirming(false);
          return;
        }
        const data = await fetchJson<{ ok: boolean; deleted: string; revoked_sessions?: number }>(
          `/api/admin/users/${encodeURIComponent(action.user.username)}`,
          {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              confirm_username: typed,
              current_password: confirmAdminPassword(),
            }),
          },
        );
        if (data) {
          const revoked = Number(data.revoked_sessions || 0);
          setConfirmAction(null);
          setConfirmUsernameInput("");
          setConfirmAdminPassword("");
          setUsersNotice(
            `Usuário @${action.user.username} excluído definitivamente (${formatSessionCount(revoked)}).`,
          );
          void loadUsers();
        }
      }
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : "Falha ao executar ação.");
    } finally {
      setConfirming(false);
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
            aria-label="Voltar ao catálogo MSflix"
          >
            <img src="/logo.svg" alt="MSflix" class="brand-logo" width="500" height="199" />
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
              <div class="inline-banner admin-banner admin-banner--ok" role="status">
                <p>{usersNotice()}</p>
                <button
                  type="button"
                  class="icon-btn icon-btn--muted focusable"
                  aria-label="Fechar aviso"
                  onClick={() => setUsersNotice("")}
                >
                  <CloseIcon size={16} />
                </button>
              </div>
            </Show>

            <Show when={usersLoading() && users().length === 0}>
              <p class="admin-empty">Carregando usuários...</p>
            </Show>

            <div class="admin-section">
              <h2 class="admin-section__title">Usuários ({users().length})</h2>
              <div class="admin-table-wrap">
                <table class="admin-table">
                  <thead>
                    <tr>
                      <th>Usuário</th>
                      <th>Nome</th>
                      <th>Papel</th>
                      <th>Status</th>
                      <th>Último login</th>
                      <th class="admin-table__num">Sessões</th>
                      <th class="admin-table__num">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={users()}>
                      {(u) => {
                        const self = () => isSelf(u.username);
                        const lastAdmin = () => isLastActiveAdmin(u);
                        return (
                          <tr>
                            <td class="admin-mono">@{u.username}</td>
                            <td>{u.name}</td>
                            <td>
                              <span class={`admin-pill ${u.role === "admin" ? "admin-pill--warn" : "admin-pill--neutral"}`}>
                                {u.role === "admin" ? "Admin" : "Usuário"}
                              </span>
                            </td>
                            <td>
                              <span class={`admin-pill ${u.status === "disabled" ? "admin-pill--bad" : "admin-pill--ok"}`}>
                                {u.status === "disabled" ? "Desativado" : "Ativo"}
                              </span>
                            </td>
                            <td class="admin-mono admin-muted">{formatDate(u.last_login_at || u.created_at)}</td>
                            <td class="admin-table__num admin-mono">{u.active_sessions}</td>
                            <td class="admin-table__num">
                              <div class="admin-actions">
                                <button
                                  type="button"
                                  class="btn btn--secondary btn--sm focusable"
                                  onClick={() => openEditModal(u)}
                                >
                                  Editar
                                </button>
                                <button
                                  type="button"
                                  class="btn btn--secondary btn--sm focusable"
                                  onClick={() => openPasswordModal(u)}
                                >
                                  Senha
                                </button>
                                <button
                                  type="button"
                                  class="btn btn--secondary btn--sm focusable"
                                  disabled={u.active_sessions === 0}
                                  onClick={() => openConfirmModal({ kind: "revoke-all-sessions", user: u })}
                                >
                                  Encerrar sessões
                                </button>
                                <Show
                                  when={u.status === "active"}
                                  fallback={
                                    <button
                                      type="button"
                                      class="btn btn--secondary btn--sm focusable"
                                      onClick={() =>
                                        openConfirmModal({ kind: "toggle-status", user: u, nextStatus: "active" })
                                      }
                                    >
                                      Reativar
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="btn btn--secondary btn--sm focusable"
                                    disabled={self() || lastAdmin()}
                                    title={
                                      self()
                                        ? "Você não pode desativar a própria conta"
                                        : lastAdmin()
                                          ? "Não é possível desativar o último admin ativo"
                                          : undefined
                                    }
                                    onClick={() =>
                                      openConfirmModal({ kind: "toggle-status", user: u, nextStatus: "disabled" })
                                    }
                                  >
                                    Desativar
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="btn btn--red btn--sm focusable"
                                  disabled={self() || lastAdmin()}
                                  title={
                                    self()
                                      ? "Você não pode excluir a própria conta"
                                      : lastAdmin()
                                        ? "Não é possível excluir o último admin ativo"
                                        : undefined
                                  }
                                  onClick={() => openConfirmModal({ kind: "delete-user", user: u })}
                                >
                                  Excluir
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      }}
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
                        <th>ID</th>
                        <th>Usuário</th>
                        <th>IP</th>
                        <th>Último acesso</th>
                        <th>Expira em</th>
                        <th class="admin-table__num">Ações</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={sessions()}>
                        {(s) => (
                          <tr>
                            <td class="admin-mono admin-muted">{s.public_id.slice(0, 8)}</td>
                            <td class="admin-mono">@{s.user}</td>
                            <td class="admin-mono admin-muted">{s.ip || "—"}</td>
                            <td class="admin-mono admin-muted">{formatDate(s.last_seen_at || s.created_at)}</td>
                            <td class="admin-mono admin-muted">{formatDate(s.expires_at)}</td>
                            <td class="admin-table__num">
                              <button
                                type="button"
                                class="btn btn--secondary btn--sm focusable"
                                onClick={() => openConfirmModal({ kind: "revoke-session", session: s })}
                              >
                                Encerrar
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
                  <p class="admin-muted">{filteredLogs().length} de {logs().length} eventos carregados.</p>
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

              <div class="admin-log-filters" aria-label="Filtros de logs">
                <input class="admin-input focusable" value={logSearch()} onInput={(e) => setLogSearch(e.currentTarget.value)} placeholder="Buscar texto, título ou rota" aria-label="Buscar nos logs" />
                <select class="admin-select focusable" value={logUser()} onChange={(e) => setLogUser(e.currentTarget.value)} aria-label="Filtrar por usuário">
                  <option value="">Todos os usuários</option>
                  <For each={logOptions().users || []}>{(value) => <option value={value}>{value}</option>}</For>
                </select>
                <select class="admin-select focusable" value={logEvent()} onChange={(e) => setLogEvent(e.currentTarget.value)} aria-label="Filtrar por evento">
                  <option value="">Todos os eventos</option>
                  <For each={logOptions().events || []}>{(value) => <option value={value}>{value}</option>}</For>
                </select>
                <select class="admin-select focusable" value={logProvider()} onChange={(e) => setLogProvider(e.currentTarget.value)} aria-label="Filtrar por provider">
                  <option value="">Todos os providers</option>
                  <For each={logOptions().providers || []}>{(value) => <option value={value}>{value}</option>}</For>
                </select>
                <select class="admin-select focusable" value={logContentType()} onChange={(e) => setLogContentType(e.currentTarget.value)} aria-label="Filtrar por tipo de conteúdo">
                  <option value="">Todos os conteúdos</option>
                  <For each={logOptions().content_types || []}>{(value) => <option value={value}>{value}</option>}</For>
                </select>
                <select class="admin-select focusable" value={logLevel()} onChange={(e) => setLogLevel(e.currentTarget.value)} aria-label="Filtrar por nível">
                  <option value="">Todos os níveis</option>
                  <For each={logOptions().levels || []}>{(value) => <option value={value}>{value}</option>}</For>
                </select>
                <button type="button" class="btn btn--secondary btn--sm focusable" onClick={clearLogFilters}>Limpar filtros</button>
                <details class="admin-log-columns">
                  <summary class="admin-select">Escolher colunas</summary>
                  <div class="admin-log-columns__menu">
                    <For each={[["time", "Quando"], ["level", "Nível"], ["event", "Evento"], ["content", "Conteúdo"], ["provider", "Provider"], ["user", "Usuário"], ["query", "Consulta"], ["duration", "Duração"]] as [LogColumn, string][]}>
                      {([column, label]) => <label><input type="checkbox" checked={logColumns()[column]} onChange={() => toggleLogColumn(column)} /> {label}</label>}
                    </For>
                  </div>
                </details>
              </div>

              <Show when={logsLoading() && logs().length === 0}>
                <p class="admin-empty">Carregando logs...</p>
              </Show>

              <Show
                when={filteredLogs().length > 0}
                fallback={<p class="admin-empty">Nenhum log registrado.</p>}
              >
                <div class="admin-table-wrap">
                  <table class="admin-table">
                    <thead>
                      <tr>
                        <Show when={logColumns().time}><th>Quando</th></Show>
                        <Show when={logColumns().level}><th>Nível</th></Show>
                        <Show when={logColumns().event}><th>Evento</th></Show>
                        <Show when={logColumns().content}><th>Conteúdo</th></Show>
                        <Show when={logColumns().provider}><th>Provider</th></Show>
                        <Show when={logColumns().user}><th>Usuário</th></Show>
                        <Show when={logColumns().query}><th>Consulta</th></Show>
                        <Show when={logColumns().duration}><th class="admin-table__num">ms</th></Show>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={filteredLogs()}>
                        {(l) => (
                          <tr>
                            <Show when={logColumns().time}><td class="admin-mono admin-muted">{formatDate(l.ts)}</td></Show>
                            <Show when={logColumns().level}><td><span class={`admin-pill ${l.level === "error" || l.level === "warn" || (l.status || 0) >= 400 ? "admin-pill--bad" : "admin-pill--ok"}`}>{l.level || l.status || "info"}</span></td></Show>
                            <Show when={logColumns().event}><td class="admin-mono">{l.event || l.method || "—"}</td></Show>
                            <Show when={logColumns().content}><td class="admin-muted">{l.content_type || l.path || "—"}<Show when={l.title}><div class="admin-mono">{l.title}</div></Show></td></Show>
                            <Show when={logColumns().provider}><td>{l.provider || "—"}</td></Show>
                            <Show when={logColumns().user}><td class="admin-mono">{l.user_hash || (l.user ? `@${l.user}` : "—")}</td></Show>
                            <Show when={logColumns().query}><td class="admin-muted" style={{ "max-width": "260px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }} title={l.query || l.detail || ""}>{l.query || l.detail || l.cache || "—"}</td></Show>
                            <Show when={logColumns().duration}><td class="admin-table__num admin-mono">{l.duration_ms ?? "—"}</td></Show>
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

      {/* Edit User Modal */}
      <Show when={editUser()}>
        {(target) => (
          <div class="modal-backdrop" onClick={() => !editing() && setEditUser(null)}>
            <div
              class="modal-card"
              role="dialog"
              aria-modal="true"
              aria-label={`Editar usuário @${target().username}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div class="modal-head">
                <h2>Editar @{target().username}</h2>
                <button
                  type="button"
                  class="icon-btn focusable"
                  aria-label="Fechar"
                  onClick={() => !editing() && setEditUser(null)}
                >
                  <CloseIcon size={20} />
                </button>
              </div>

              <Show when={editError()}>
                <div class="inline-banner admin-banner" role="alert">
                  <p>{editError()}</p>
                </div>
              </Show>

              <form class="settings-form" onSubmit={handleEditUser}>
                <label>
                  Nome exibido
                  <input
                    type="text"
                    value={editName()}
                    required
                    maxLength={80}
                    onInput={(e) => setEditName(e.currentTarget.value)}
                  />
                </label>
                <label>
                  Papel
                  <select
                    class="admin-select focusable"
                    value={editRole()}
                    disabled={isSelf(target().username) || isLastActiveAdmin(target())}
                    onChange={(e) => setEditRole(e.currentTarget.value === "admin" ? "admin" : "user")}
                  >
                    <option value="user">Usuário</option>
                    <option value="admin">Admin</option>
                  </select>
                </label>
                <label>
                  Status
                  <select
                    class="admin-select focusable"
                    value={editStatus()}
                    disabled={isSelf(target().username) || isLastActiveAdmin(target())}
                    onChange={(e) => setEditStatus(e.currentTarget.value === "disabled" ? "disabled" : "active")}
                  >
                    <option value="active">Ativo</option>
                    <option value="disabled">Desativado</option>
                  </select>
                </label>
                <Show when={editStatus() === "disabled" || (target().role === "admin" && editRole() === "user")}>
                  <p class="modal-note">
                    Alterar status para desativado ou rebaixar um admin encerra todas as sessões ativas do usuário.
                  </p>
                </Show>

                <div class="settings-actions">
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm focusable"
                    onClick={() => setEditUser(null)}
                    disabled={editing()}
                  >
                    Cancelar
                  </button>
                  <button type="submit" class="btn btn--red btn--sm focusable" disabled={editing()}>
                    {editing() ? "Salvando..." : "Salvar alterações"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </Show>

      {/* Change Password Modal */}
      <Show when={passwordUser()}>
        {(target) => (
          <div class="modal-backdrop" onClick={() => !changingPassword() && setPasswordUser(null)}>
            <div
              class="modal-card"
              role="dialog"
              aria-modal="true"
              aria-label={`Trocar senha de @${target().username}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div class="modal-head">
                <h2>Trocar senha — @{target().username}</h2>
                <button
                  type="button"
                  class="icon-btn focusable"
                  aria-label="Fechar"
                  onClick={() => !changingPassword() && setPasswordUser(null)}
                >
                  <CloseIcon size={20} />
                </button>
              </div>

              <p class="modal-note">
                Ao redefinir a senha, todas as sessões ativas de @{target().username} serão imediatamente encerradas.
              </p>

              <Show when={passwordError()}>
                <div class="inline-banner admin-banner" role="alert">
                  <p>{passwordError()}</p>
                </div>
              </Show>

              <form class="settings-form" onSubmit={handleChangePassword}>
                <label>
                  Nova senha
                  <input
                    type="password"
                    value={nextPassword()}
                    placeholder="Mínimo 6 caracteres"
                    autocomplete="new-password"
                    required
                    minLength={6}
                    maxLength={200}
                    onInput={(e) => setNextPassword(e.currentTarget.value)}
                  />
                </label>
                <label>
                  Confirmar nova senha
                  <input
                    type="password"
                    value={nextPasswordConfirm()}
                    placeholder="Repita a nova senha"
                    autocomplete="new-password"
                    required
                    minLength={6}
                    maxLength={200}
                    onInput={(e) => setNextPasswordConfirm(e.currentTarget.value)}
                  />
                </label>

                <div class="settings-actions">
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm focusable"
                    onClick={() => setPasswordUser(null)}
                    disabled={changingPassword()}
                  >
                    Cancelar
                  </button>
                  <button type="submit" class="btn btn--red btn--sm focusable" disabled={changingPassword()}>
                    {changingPassword() ? "Atualizando..." : "Redefinir senha"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </Show>

      {/* Confirmation Modal (Delete / Disable / Reactivate / Revoke) */}
      <Show when={confirmAction()}>
        {(action) => (
          <div class="modal-backdrop" onClick={() => !confirming() && setConfirmAction(null)}>
            <div
              class="modal-card"
              role="dialog"
              aria-modal="true"
              aria-label="Confirmar ação administrativa"
              onClick={(e) => e.stopPropagation()}
            >
              <div class="modal-head">
                <h2>
                  {action().kind === "delete-user"
                    ? `Excluir @${(action() as Extract<ConfirmAction, { kind: "delete-user" }>).user.username}`
                    : action().kind === "revoke-all-sessions"
                      ? `Encerrar sessões de @${(action() as Extract<ConfirmAction, { kind: "revoke-all-sessions" }>).user.username}`
                      : action().kind === "revoke-session"
                        ? `Encerrar sessão`
                        : (action() as Extract<ConfirmAction, { kind: "toggle-status" }>).nextStatus === "disabled"
                          ? `Desativar @${(action() as Extract<ConfirmAction, { kind: "toggle-status" }>).user.username}`
                          : `Reativar @${(action() as Extract<ConfirmAction, { kind: "toggle-status" }>).user.username}`}
                </h2>
                <button
                  type="button"
                  class="icon-btn focusable"
                  aria-label="Fechar"
                  onClick={() => !confirming() && setConfirmAction(null)}
                >
                  <CloseIcon size={20} />
                </button>
              </div>

              <Show when={confirmError()}>
                <div class="inline-banner admin-banner" role="alert">
                  <p>{confirmError()}</p>
                </div>
              </Show>

              <form class="settings-form" onSubmit={handleConfirmAction}>
                <Show when={action().kind === "toggle-status"}>
                  {(() => {
                    const a = action() as Extract<ConfirmAction, { kind: "toggle-status" }>;
                    return (
                      <p class="modal-note modal-note--bright">
                        {a.nextStatus === "disabled"
                          ? `Desativar @${a.user.username} bloqueia novos logins e encerra ${a.user.active_sessions} sessão(ões) ativa(s).`
                          : `Reativar @${a.user.username} permite que a conta faça login novamente.`}
                      </p>
                    );
                  })()}
                </Show>

                <Show when={action().kind === "revoke-all-sessions"}>
                  {(() => {
                    const a = action() as Extract<ConfirmAction, { kind: "revoke-all-sessions" }>;
                    return (
                      <p class="modal-note modal-note--bright">
                        Todas as sessões ativas de @{a.user.username} ({a.user.active_sessions}) serão imediatamente desconectadas.
                      </p>
                    );
                  })()}
                </Show>

                <Show when={action().kind === "revoke-session"}>
                  {(() => {
                    const a = action() as Extract<ConfirmAction, { kind: "revoke-session" }>;
                    return (
                      <p class="modal-note modal-note--bright">
                        Encerrar a sessão <span class="admin-mono">{a.session.public_id.slice(0, 8)}</span> de @{a.session.user} (IP {a.session.ip || "—"})?
                      </p>
                    );
                  })()}
                </Show>

                <Show when={action().kind === "delete-user"}>
                  {(() => {
                    const a = action() as Extract<ConfirmAction, { kind: "delete-user" }>;
                    return (
                      <>
                        <p class="modal-note modal-note--bright">
                          Esta ação é permanente. O usuário @{a.user.username} e suas {a.user.active_sessions} sessão(ões) serão removidos definitivamente do D1.
                        </p>
                        <label>
                          Digite <span class="admin-mono">{a.user.username}</span> para confirmar
                          <input
                            type="text"
                            value={confirmUsernameInput()}
                            placeholder={a.user.username}
                            autocomplete="off"
                            required
                            onInput={(e) => setConfirmUsernameInput(e.currentTarget.value)}
                          />
                        </label>
                        <label>
                          Sua senha atual de administrador
                          <input
                            type="password"
                            value={confirmAdminPassword()}
                            placeholder="Confirme sua senha"
                            autocomplete="current-password"
                            required
                            onInput={(e) => setConfirmAdminPassword(e.currentTarget.value)}
                          />
                        </label>
                      </>
                    );
                  })()}
                </Show>

                <div class="settings-actions">
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm focusable"
                    onClick={() => setConfirmAction(null)}
                    disabled={confirming()}
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    class={`btn btn--sm focusable ${
                      action().kind === "toggle-status" &&
                      (action() as Extract<ConfirmAction, { kind: "toggle-status" }>).nextStatus === "active"
                        ? "btn--primary"
                        : "btn--red"
                    }`}
                    disabled={confirming()}
                  >
                    {confirming()
                      ? "Processando..."
                      : action().kind === "delete-user"
                        ? "Excluir definitivamente"
                        : action().kind === "revoke-all-sessions"
                          ? "Encerrar todas"
                          : action().kind === "revoke-session"
                            ? "Encerrar sessão"
                            : (action() as Extract<ConfirmAction, { kind: "toggle-status" }>).nextStatus === "disabled"
                              ? "Desativar usuário"
                              : "Reativar usuário"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
