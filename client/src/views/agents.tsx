import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { connectionLabel } from "@shared/liveness";
import { SUGGESTED_DAEMON_URL, type AgentIdentityDto, type AgentViewDto, type ConnectionDto, type TokenDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";

type Catalog = {
  providers: Array<{ id: string; label?: string; models: Array<{ id: string; label?: string }> }>;
  workspaces: Array<{ id: string; cwd: string; title: string | null }>;
  projects?: CatalogProject[];
};

type Run = (action: () => Promise<void>) => Promise<void>;

export function Agents({
  connections,
  identities,
  tokens,
  onChange,
}: {
  connections: ConnectionDto[];
  identities: AgentIdentityDto[];
  tokens: TokenDto[];
  onChange: () => void;
}) {
  const [tab, setTab] = useState<"hosts" | "tokens">("hosts");
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState(connections[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const op = usePending();
  const busy = op.pending;
  const [creating, setCreating] = useState<"identity" | "token" | null>(null);
  const current = connections.find((item) => item.id === selected) ?? connections[0];
  const liveTokens = tokens.filter((token) => !token.revokedAt);

  async function run(action: () => Promise<void>) {
    if (!op.begin()) return;
    setError(null);
    try {
      await action();
      onChange();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "操作失败";
      const hint = err instanceof ApiError ? err.hint : "";
      setError(hint ? `${message} ${hint}` : message);
      onChange();
    } finally {
      op.end();
    }
  }

  return (
    <div className="stack page-wrap wide">
      <header className="page-head">
        <div>
          <h2>宿主机与令牌</h2>
          <p>这里管的是 Paseo 宿主机连接，不是某一个角色。令牌决定 Agent 能做任务还是能管整张台子。</p>
        </div>
        <Button type="button" onClick={() => setAdding(true)}>+ 添加宿主机</Button>
      </header>
      <div className="tabs" role="tablist" aria-label="宿主机分区">
        <button type="button" role="tab" aria-selected={tab === "hosts"} onClick={() => setTab("hosts")}>Paseo 宿主机 ({connections.length})</button>
        <button type="button" role="tab" aria-selected={tab === "tokens"} onClick={() => setTab("tokens")}>访问令牌与身份 ({liveTokens.length})</button>
      </div>
      {error ? <p className="note bad">{error}</p> : null}
      {tab === "hosts" ? (
        <div className="master" role="tabpanel">
          <section className="panel">
            <h3>宿主机</h3>
            {connections.length === 0 ? (
              <div className="empty">
                <h2>还没有宿主机</h2>
                <p>点右上角「+ 添加宿主机」。本机填实际的 WebSocket。{SUGGESTED_DAEMON_URL} 只是官方文档里的建议。其他设备先启用 relay，再把配对链接粘贴过来。</p>
              </div>
            ) : connections.map((connection) => {
              const active = connection.agents.filter(isActiveSession).length;
              const fresh = connection.freshness === "live" ? "live" : connection.connection === "error" ? "error" : "stale";
              return (
                <button key={connection.id} type="button" className="row-link" data-active={connection.id === current?.id} onClick={() => setSelected(connection.id)}>
                  <div className="chips">
                    <span className="status-dot" data-kind={fresh} aria-hidden="true" />
                    <strong>{connection.name}</strong>
                    <span className="chip">{connection.transport === "relay" ? "中继" : "本机"}</span>
                    {connection.injectFolioMcp ? null : <span className="chip" data-kind="stale">未注入 MCP</span>}
                    <span className="chip" data-kind={fresh}>{connection.retrying ? `重连中 #${connection.retryAttempt}` : connectionLabel(connection.connection)}</span>
                  </div>
                  <div className="tiny">{connection.place}</div>
                  <div className="tiny">活跃 {active} / 共 {connection.agents.length}</div>
                </button>
              );
            })}
          </section>
          <section className="panel">
            {current ? <ConnectionDetail key={current.id} connection={current} busy={busy} onRun={run} onDelete={() => setSelected("")} onRefresh={onChange} /> : (
              <div className="empty">
                <h2>还没有可看的宿主机</h2>
                <p>点「+ 添加宿主机」。连上之后，这里只显示守护进程返回的模型和目录。</p>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="stack" role="tabpanel">
          <section className="panel">
            <h3>访问令牌</h3>
            <p className="tiny">task_worker 只读写分给自己的任务。admin 可以走 REST 和 HTTP MCP 管项目、模板、流程和事件。代过纯人工终审必须单独打开。</p>
            {!creating && <Button type="button" variant="outline" onClick={() => setCreating("token")}>新建令牌</Button>}
            {creating === "token" && <fieldset disabled={busy}><TokenForm identities={identities} busy={busy} onIssue={(body) => run(async () => {
              const issued = await api.request<{ secret: string }>("/api/tokens", { method: "POST", body: JSON.stringify(body) });
              setCreating(null);
              setSecret(issued.secret);
            })} /><Button type="button" variant="ghost" onClick={() => setCreating(null)}>取消</Button></fieldset>}
            {liveTokens.map((token) => (
              <div key={token.id} className="plain-row token-row">
                <div className="chips">
                  <strong>{token.name}</strong>
                  <span className="chip" data-kind={token.scope === "admin" ? "in_progress" : "live"}>{token.scope === "admin" ? "admin" : "task_worker"}</span>
                  {token.canApproveHumanStages ? <span className="chip" data-kind="awaiting_review">可代过人工终审</span> : null}
                  <span className="mono">{token.tokenPrefix}…</span>
                  <span className="tiny">{formatWhen(token.createdAt)}</span>
                </div>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => run(async () => { await api.request(`/api/tokens/${token.id}`, { method: "DELETE" }); notify("令牌已吊销"); })}>吊销</Button>
              </div>
            ))}
          </section>
          <details className="panel">
            <summary>传统身份</summary>
            <p className="tiny">身份只用来把任务分给一个名字，并作为令牌的持有者。它不是 Paseo 里的角色模板。</p>
            {!creating && <Button type="button" variant="outline" onClick={() => setCreating("identity")}>新建身份</Button>}
            {creating === "identity" && <fieldset disabled={busy}><IdentityForm onCreate={(displayName) => run(async () => {
              await api.request("/api/identities", { method: "POST", body: JSON.stringify({ displayName }) });
              setCreating(null); notify("身份已建立");
            })} /><Button type="button" variant="ghost" onClick={() => setCreating(null)}>取消</Button></fieldset>}
            {identities.length === 0 ? <p className="muted">还没有身份。</p> : identities.map((identity) => (
              <div key={identity.id} className="plain-row">
                <strong>{identity.displayName}</strong>
                <span className="mono">{identity.agentKey}</span>
              </div>
            ))}
          </details>
        </div>
      )}
      <Dialog open={adding} onOpenChange={(next) => { if (!busy) setAdding(next); }} title="添加宿主机" description="本机填 WebSocket。其他设备粘贴中继配对链接。密码可空。">
        {error && <p className="note bad">{error}</p>}
        <fieldset disabled={busy}><ConnectionForm onCreate={(body) => run(async () => {
          const { autoConnect, ...payload } = body;
          const created = await api.request<{ connection: ConnectionDto }>("/api/connections", { method: "POST", body: JSON.stringify(payload) });
          setSelected(created.connection.id);
          setAdding(false);
          notify("宿主机已添加");
          if (autoConnect) {
            await api.request(`/api/connections/${created.connection.id}/watch`, { method: "POST", body: "{}" });
          }
        })} /><Button type="button" variant="ghost" onClick={() => setAdding(false)}>取消</Button></fieldset>
      </Dialog>
      <Dialog open={Boolean(secret)} onOpenChange={(open) => { if (!open) setSecret(null); }} title="令牌只显示这一次" description="交给对应的 Agent 或 CLI。Folio 不会把它存进浏览器。">
        <p className="secret">{secret}</p>
        <Button type="button" onClick={() => { if (secret) void copyText(secret); }}>复制</Button>
      </Dialog>
    </div>
  );
}

function TokenForm({
  identities,
  busy,
  onIssue,
}: {
  identities: AgentIdentityDto[];
  busy: boolean;
  onIssue: (body: { agentKey: string; name: string; scope: "task_worker" | "admin"; canApproveHumanStages: boolean }) => void;
}) {
  const [agentKey, setAgentKey] = useState(identities[0]?.agentKey ?? "");
  const [name, setName] = useState("工作令牌");
  const [scope, setScope] = useState<"task_worker" | "admin">("task_worker");
  const [canApprove, setCanApprove] = useState(false);
  useEffect(() => {
    if (!agentKey && identities[0]) setAgentKey(identities[0].agentKey);
  }, [agentKey, identities]);
  if (identities.length === 0) return <p className="tiny">先在下面的传统身份里建一个持有者，再签发令牌。</p>;
  return (
    <form className="form-grid form-narrow" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      onIssue({ agentKey, name, scope, canApproveHumanStages: scope === "admin" && canApprove });
    }}>
      <div className="split">
        <Field label="持有身份">
          <select value={agentKey} onChange={(event) => setAgentKey(event.target.value)}>
            {identities.map((identity) => <option key={identity.agentKey} value={identity.agentKey}>{identity.displayName}</option>)}
          </select>
        </Field>
        <Field label="令牌名"><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
      </div>
      <Field label="作用域">
        <select value={scope} onChange={(event) => setScope(event.target.value as "task_worker" | "admin")}>
          <option value="task_worker">task_worker · 只读写自身任务</option>
          <option value="admin">admin · 管家全功能，含 REST 与 HTTP MCP</option>
        </select>
      </Field>
      {scope === "admin" ? (
        <label className="tiny">
          <input type="checkbox" checked={canApprove} onChange={(event) => setCanApprove(event.target.checked)} />
          允许代过纯人工终审阶段。默认关闭。没打开时，admin 也不能代替人点过 human_only。
        </label>
      ) : null}
      <Button type="submit" disabled={busy}>签发令牌</Button>
    </form>
  );
}

function IdentityForm({ onCreate }: { onCreate: (displayName: string) => void }) {
  const [displayName, setDisplayName] = useState("");
  return (
    <form className="form-grid form-narrow" onSubmit={(event: FormEvent) => { event.preventDefault(); onCreate(displayName); }}>
      <Field label="新的身份"><input value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></Field>
      <Button type="submit" variant="outline" size="sm">建立身份</Button>
    </form>
  );
}

function ConnectionForm({ onCreate }: { onCreate: (body: { name: string; url: string; password?: string; autoConnect: boolean }) => void }) {
  const [name, setName] = useState("一台 Paseo");
  const [url, setUrl] = useState("");
  const [password, setPassword] = useState("");
  const [autoConnect, setAutoConnect] = useState(true);
  return (
    <form className="form-grid" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      onCreate({ name, url, password: password || undefined, autoConnect });

    }}>
      <Field label="名称"><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="守护进程密码，可空"><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" /></Field>
      <Field label="本机地址或中继配对链接">
        <textarea value={url} rows={3} onChange={(event) => setUrl(event.target.value)} placeholder={"本机：ws://127.0.0.1:6767/ws\n其他设备：粘贴配对链接"} />
      </Field>
      <label className="tiny">
        <input type="checkbox" checked={autoConnect} onChange={(event) => setAutoConnect(event.target.checked)} />
        添加后立即连接（断线自动退避重连，最长间隔 60 秒）
      </label>
      <Button type="submit" variant="outline">添加宿主机</Button>
    </form>
  );
}

function ConnectionDetail({
  connection,
  busy,
  onRun,
  onDelete,
  onRefresh,
}: {
  connection: ConnectionDto;
  busy: boolean;
  onRun: Run;
  onDelete: () => void;
  onRefresh: () => void;
}) {
  const [result, setResult] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [inject, setInject] = useState(connection.injectFolioMcp);
  const [pending, setPending] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const catalogTicket = useRef(0);
  useEffect(() => {
    setInject(connection.injectFolioMcp);
  }, [connection.injectFolioMcp]);

  async function toggleInject(next: boolean) {
    const previous = inject;
    setInject(next);
    setPending(true);
    setToggleError(null);
    try {
      const saved = await api.request<{ connection: ConnectionDto }>(`/api/connections/${connection.id}`, {
        method: "PATCH",
        body: JSON.stringify({ injectFolioMcp: next }),
      });
      setInject(saved.connection.injectFolioMcp);
      notify("MCP 注入设置已保存");
      onRefresh();
    } catch (err) {
      setInject(previous);
      const message = err instanceof ApiError ? err.message : "保存失败";
      const hint = err instanceof ApiError && err.hint ? err.hint : "";
      setToggleError(hint ? `${message} ${hint}` : message);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="stack">
      <div className="host-card-head">
        <div>
          <div className="chips">
            <strong className="host-name">{connection.name}</strong>
            <span className="chip">{connection.transport === "relay" ? "中继" : "本机"}</span>
            {inject ? null : <span className="chip" data-kind="stale">未注入 MCP</span>}
            <span className="chip" data-kind={connection.freshness === "live" ? "live" : "stale"}>
              {connection.freshness === "live" ? "在线" : connection.retrying ? `自动重连中（第 ${connection.retryAttempt} 次）` : connection.freshness === "stale" ? "离线快照" : "未连接"}
            </span>
          </div>
          <p className="tiny break">{connection.place}</p>
        </div>
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onRun(async () => {
            const tested = await api.request<{ ok: boolean; agentCount?: number; error?: { message: string; hint: string } }>(`/api/connections/${connection.id}/test`, { method: "POST" });
            setResult(tested.ok ? `测试成功，读到 ${tested.agentCount ?? 0} 个会话。` : `${tested.error?.message ?? "测试失败"} ${tested.error?.hint ?? ""}`);
          })}>测试连接</Button>
          {connection.watchEnabled ? (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onRun(() => api.request(`/api/connections/${connection.id}/unwatch`, { method: "POST" }).then(() => notify("已提交断开连接请求")))}>断开连接</Button>
          ) : (
            <Button type="button" disabled={busy} onClick={() => onRun(() => api.request(`/api/connections/${connection.id}/watch`, { method: "POST" }).then(() => notify("已提交连接请求")))}>连接</Button>
          )}
          <Button type="button" variant="outline" disabled={busy} onClick={() => onRun(async () => {
            const ticket = catalogTicket.current + 1;
            catalogTicket.current = ticket;
            const connectionId = connection.id;
            const payload = await api.request<Catalog>(`/api/connections/${connectionId}/catalog`);
            if (ticket !== catalogTicket.current || connection.id !== connectionId) return;
            setCatalog(payload);
          })}>拉取模型与目录</Button>
        </div>
      </div>
      <label className="tiny choice">
        <input
          type="checkbox"
          checked={inject}
          disabled={pending || busy}
          onChange={(event) => { void toggleInject(event.target.checked); }}
        />
        新建阶段 Agent 时注入 Folio MCP
      </label>
      <p className="tiny">只影响之后新建的阶段 Agent，已在跑的会话不变。关闭后 Agent 不能自己交付，需要人在 Folio 里通过或打回。</p>
      {toggleError ? <p className="note bad">{toggleError}</p> : null}
      {connection.lastError ? <p className="note bad">{connection.lastError.message} {connection.lastError.hint}</p> : null}
      {connection.retrying && connection.nextRetryAt ? (
        <p className="note">连接异常，系统正在后台自动退避重连（最长间隔 60 秒）。下次尝试：{formatWhen(connection.nextRetryAt)}。点「断开连接」可停止重试。</p>
      ) : null}
      {result ? <p className="note">{result}</p> : null}
      {catalog ? (
        <>
          <div className="section">
            <h3>可用模型</h3>
            <ModelGroups providers={catalog.providers} />
          </div>
          <ProjectList projects={catalogProjects(catalog)} />
        </>
      ) : <p className="tiny">还没有拉取。点「拉取模型与目录」读取这台宿主机返回的模型和目录。</p>}
      <SessionBoard agents={connection.agents} />
      <div className="danger-row">
        <p className="tiny">删除只移除这台宿主机和它的连接配置。已经建立的任务不会被删掉。</p>
        <Button type="button" variant="danger" disabled={busy} onClick={() => onRun(async () => {
          await api.request(`/api/connections/${connection.id}`, { method: "DELETE" });
          notify("宿主机已删除");
          onDelete();
        })}>删除宿主机</Button>
      </div>
    </div>
  );
}

function ModelGroups({ providers }: { providers: Catalog["providers"] }) {
  if (providers.length === 0) return <p className="tiny">没有模型</p>;
  return (
    <div className="model-groups">
      {providers.map((provider) => <ModelGroup key={provider.id} provider={provider} />)}
    </div>
  );
}

function ModelGroup({ provider }: { provider: Catalog["providers"][number] }) {
  const [open, setOpen] = useState(false);
  const models = provider.models;
  const shown = open || models.length <= 12 ? models : models.slice(0, 12);
  return (
    <div className="model-group">
      <strong>{provider.label || provider.id}</strong>
      {models.length === 0 ? <p className="tiny">没有模型</p> : (
        <div className="chip-grid">
          {shown.map((model) => {
            const label = model.label || model.id;
            return <span key={`${provider.id}:${model.id}`} className="chip" title={label}>{label}</span>;
          })}
        </div>
      )}
      {models.length > 12 && !open ? (
        <button type="button" className="linkish" onClick={() => setOpen(true)}>展开全部 {models.length} 个模型</button>
      ) : null}
    </div>
  );
}

function ProjectList({ projects }: { projects: CatalogProject[] }) {
  return (
    <div className="section">
      <h3>已注册项目 ({projects.length})</h3>
      {projects.length === 0 ? <p className="tiny">没有已注册项目</p> : (
        <div className="path-list">
          {projects.map((project) => (
            <div key={project.id} className="path-row project-line" title={project.rootPath}>
              <span className="project-name">{project.name}</span>
              <span className="mono">{project.rootPath}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function isActiveSession(agent: AgentViewDto): boolean {
  return agent.status !== "closed" && agent.execution !== "closed";
}

function SessionBoard({ agents }: { agents: AgentViewDto[] }) {
  const activeCount = agents.filter(isActiveSession).length;
  const [scope, setScope] = useState<"active" | "all">(activeCount > 0 ? "active" : "all");
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const scoped = agents.filter((agent) => scope === "all" || isActiveSession(agent));
  const matched = scoped.filter((agent) => {
    if (!needle) return true;
    return `${agent.title ?? ""} ${agent.cwd} ${agent.model ?? ""}`.toLowerCase().includes(needle);
  }).slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const truncate = activeCount === 0 && scope === "all" && !expanded && needle.length === 0 && matched.length > 8;
  const shown = truncate ? matched.slice(0, 8) : matched;
  return (
    <div className="section">
      <h3>会话</h3>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="会话范围">
          <button type="button" aria-pressed={scope === "active"} onClick={() => setScope("active")}>活跃 ({activeCount})</button>
          <button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>全部 ({agents.length})</button>
        </div>
        <input className="session-search" aria-label="搜索会话" placeholder="标题、路径或模型" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      {agents.length === 0 ? <p className="tiny">当前没有可展示的会话。</p> : null}
      {agents.length > 0 && shown.length === 0 ? <p className="tiny">{scope === "active" && needle.length === 0 ? "当前没有活跃会话。" : "没有符合条件的会话。"}</p> : null}
      {truncate ? <p className="tiny">当前没有活跃会话，已展示最近 8 条已关闭会话</p> : null}
      <div className="session-grid">
        {shown.map((agent) => {
          const title = agent.title || agent.id;
          const meta = [agent.provider, agent.model, agent.cwd].filter((item) => item && item.length > 0).join(" · ");
          return (
            <article key={agent.id} className="session-card">
              <div className="session-top">
                <strong className="clamp-2" title={title}>{title}</strong>
                <span className="chip" data-kind={agent.snapshot === "live" ? "live" : "stale"} title={agent.label}>{agent.label}</span>
              </div>
              <div className="session-meta" title={meta}>{meta}</div>
            </article>
          );
        })}
      </div>
      {truncate ? <button type="button" className="linkish" onClick={() => setExpanded(true)}>展开全部 {agents.length} 条</button> : null}
    </div>
  );
}
