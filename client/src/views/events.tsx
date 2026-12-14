import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { EventSourceDto, ExternalEventDto, ProjectDto, RoutingRule, WorkflowTemplateDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { explainError } from "@/lib/labels";
import { message } from "@/lib/messages";
import { useTranslator } from "@/lib/language";
import { projectOptionText } from "@/lib/project-label";

const PRESETS = ["generic", "github", "jira", "chat_digest", "ticket"];

type RuleDraft = {
  key: string;
  eventTypes: string[];
  labelsAny: string[];
  titleContains: string;
  priorities: string[];
  payloadRows: PayloadRow[];
  catchAll: boolean;
  action: "create_or_update" | "comment_only" | "ignore";
  projectId: string;
  templateId: string;
  autoStart: "" | "true" | "false";
};

type PayloadRow = { key: string; valueType: "string" | "number" | "boolean"; value: string };

type SourceDraft = {
  id: string | null;
  name: string;
  sourceType: string;
  customType: string;
  enabled: boolean;
  defaultProjectId: string;
  defaultTemplateId: string;
  autoStart: boolean;
  rules: RuleDraft[];
};

type Reveal = { url: string; secret: string | null };

let ruleSeq = 0;

export function Events({ projects, onOpenTask }: { projects: ProjectDto[]; onOpenTask: (id: string) => void }) {
  const t = useTranslator();
  const [sources, setSources] = useState<EventSourceDto[]>([]);
  const [events, setEvents] = useState<ExternalEventDto[]>([]);
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [draft, setDraft] = useState<SourceDraft>(blankSource());
  const [error, setError] = useState<string | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [testing, setTesting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = sources.find((item) => item.id === selectedId) ?? sources[0];
  const op = usePending();

  async function load() {
    const [sourcePayload, eventPayload, templatePayload] = await Promise.all([
      api.request<{ sources: EventSourceDto[] }>("/api/event-sources"),
      api.request<{ events: ExternalEventDto[] }>("/api/events?limit=50"),
      api.request<{ templates: WorkflowTemplateDto[] }>("/api/templates"),
    ]);
    setSources(sourcePayload.sources);
    setEvents(eventPayload.events);
    setTemplates(templatePayload.templates);
  }

  useEffect(() => {
    load().catch((err: unknown) => setError(explainError(err)));
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const sourceType = draft.sourceType === "custom" ? draft.customType.trim() : draft.sourceType;
    const body = {
      name: draft.name.trim(),
      sourceType,
      enabled: draft.enabled,
      defaultProjectId: draft.defaultProjectId || null,
      defaultTemplateId: draft.defaultTemplateId || null,
      autoStart: draft.autoStart,
      routingRules: [] as RoutingRule[],
    };
    const routingRules: RoutingRule[] = [];
    for (const rule of draft.rules) {
      const built = rulePayload(rule);
      if ("error" in built) {
        setError(built.error);
        return;
      }
      routingRules.push(built.rule);
    }
    body.routingRules = routingRules;
    if (!op.begin()) return;
    try {
      const saved = draft.id
        ? await api.request<{ source: EventSourceDto; webhookSecret?: string }>(`/api/event-sources/${draft.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await api.request<{ source: EventSourceDto; webhookSecret?: string }>("/api/event-sources", { method: "POST", body: JSON.stringify(body) });
      if (saved.webhookSecret) setReveal({ url: hookUrl(saved.source.id), secret: saved.webhookSecret });
      setSelectedId(saved.source.id);
      setEditing(false);
      if (!saved.webhookSecret) notify(message("eventSourceSaved"));
      await load();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function regenerate() {
    if (!draft.id) return;
    if (!op.begin()) return;
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const webhookSecret = `whs_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    setError(null);
    try {
      const saved = await api.request<{ source: EventSourceDto; webhookSecret?: string }>(`/api/event-sources/${draft.id}`, {
        method: "PATCH",
        body: JSON.stringify({ webhookSecret }),
      });
      setReveal({ url: hookUrl(saved.source.id), secret: saved.webhookSecret ?? webhookSecret });
      await load();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function remove() {
    if (!draft.id) { setDraft(blankSource()); return; }
    if (!window.confirm(`确定删除事件源「${draft.name}」吗？删除后该 Webhook 地址将失效，无法撤销。`) || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/event-sources/${draft.id}`, { method: "DELETE" });
      setEditing(false);
      notify(message("eventSourceDeleted"));
      await load();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  return (
    <div className="stack page-wrap wide">
      <header className="page-head">
        <div>
          <h2>外部事件</h2>
        </div>
      </header>
      {error ? <p className="note bad">{error}</p> : null}
      <div className="master">
        <section className="panel">
          <h3>事件源</h3>
          <Button type="button" size="sm" variant="outline" disabled={op.pending} onClick={() => { setDraft(blankSource()); setEditing(true); setError(null); }}>新建事件源</Button>
          {sources.length === 0 ? <p className="tiny">还没有事件源。</p> : sources.map((source) => (
            <button key={source.id} type="button" className="row-link" disabled={op.pending} data-active={(editing ? draft.id : selected?.id) === source.id} onClick={() => { setSelectedId(source.id); setEditing(false); setError(null); }}>
              <div className="chips">
                <strong>{source.name}</strong>
                <span className="chip" data-kind={source.enabled ? "live" : "stale"}>{source.enabled ? "启用" : "停用"}</span>
              </div>
              <div className="tiny">{source.sourceType}{source.hasWebhookSecret ? " · 已设密钥" : " · 无密钥"}</div>
            </button>
          ))}
        </section>
        <section className="panel">
          {editing ? <fieldset disabled={op.pending}><form className="form-grid" onSubmit={save}>
            <Field label="名称"><input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
            <Field label="类型">
              <select value={PRESETS.includes(draft.sourceType) ? draft.sourceType : "custom"} onChange={(event) => setDraft({ ...draft, sourceType: event.target.value, customType: event.target.value === "custom" ? draft.customType : "" })}>
                {PRESETS.map((item) => <option key={item} value={item}>{item}</option>)}
                <option value="custom">自定义</option>
              </select>
            </Field>
            {!PRESETS.includes(draft.sourceType) || draft.sourceType === "custom" ? (
              <Field label="自定义类型"><input value={draft.customType} onChange={(event) => setDraft({ ...draft, customType: event.target.value, sourceType: "custom" })} /></Field>
            ) : null}
            <label className="tiny"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> 启用</label>
            <Field label="默认项目">
              <select value={draft.defaultProjectId} onChange={(event) => setDraft({ ...draft, defaultProjectId: event.target.value })}>
                <option value="">不设</option>
                {projects.map((item) => <option key={item.id} value={item.id}>{projectOptionText(item.name, item.isDefault, t("defaultProjectMark"))}</option>)}
              </select>
            </Field>
            <Field label="默认模板">
              <select value={draft.defaultTemplateId} onChange={(event) => setDraft({ ...draft, defaultTemplateId: event.target.value })}>
                <option value="">不设</option>
                {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <label className="tiny"><input type="checkbox" checked={draft.autoStart} onChange={(event) => setDraft({ ...draft, autoStart: event.target.checked })} /> 命中后自动启动流程</label>
            <h3>路由规则</h3>
            {draft.rules.map((rule) => (
              <fieldset key={rule.key} className="stage-box">
                <legend>{rule.action}</legend>
                <label className="tiny">
                  <input type="checkbox" checked={rule.catchAll} onChange={(event) => updateRule(setDraft, rule.key, { catchAll: event.target.checked })} />
                  无条件兜底匹配（Catch-all）
                </label>
                {rule.catchAll ? <p className="tiny">匹配所有入站事件，忽略下方条件。</p> : <p className="tiny">需至少填写一条条件；多值项请逐条添加（含逗号的内容不会被自动拆分）。</p>}
                <TokenList label="事件类型" values={rule.eventTypes} onChange={(eventTypes) => updateRule(setDraft, rule.key, { eventTypes })} />
                <TokenList label="标签任一命中" values={rule.labelsAny} onChange={(labelsAny) => updateRule(setDraft, rule.key, { labelsAny })} />
                <Field label="标题包含"><input value={rule.titleContains} onChange={(event) => updateRule(setDraft, rule.key, { titleContains: event.target.value })} /></Field>
                <TokenList label="优先级" values={rule.priorities} onChange={(priorities) => updateRule(setDraft, rule.key, { priorities })} />
                <PayloadEditor rows={rule.payloadRows} onChange={(payloadRows) => updateRule(setDraft, rule.key, { payloadRows })} />
                <Field label="动作">
                  <select value={rule.action} onChange={(event) => updateRule(setDraft, rule.key, { action: event.target.value as RuleDraft["action"] })}>
                    <option value="create_or_update">创建或更新</option>
                    <option value="comment_only">只记评论</option>
                    <option value="ignore">忽略</option>
                  </select>
                </Field>
                <Field label="目标项目">
                  <select value={rule.projectId} onChange={(event) => updateRule(setDraft, rule.key, { projectId: event.target.value })}>
                    <option value="">用事件源默认</option>
                    {projects.map((item) => <option key={item.id} value={item.id}>{projectOptionText(item.name, item.isDefault, t("defaultProjectMark"))}</option>)}
                  </select>
                </Field>
                <Field label="目标模板">
                  <select value={rule.templateId} onChange={(event) => updateRule(setDraft, rule.key, { templateId: event.target.value })}>
                    <option value="">用事件源默认</option>
                    {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </Field>
                <Field label="这条规则自动启动">
                  <select value={rule.autoStart} onChange={(event) => updateRule(setDraft, rule.key, { autoStart: event.target.value as RuleDraft["autoStart"] })}>
                    <option value="">继承事件源默认</option>
                    <option value="true">开启自动启动</option>
                    <option value="false">关闭自动启动</option>
                  </select>
                </Field>
                <Button type="button" size="sm" variant="ghost" onClick={() => setDraft((current) => ({ ...current, rules: current.rules.filter((item) => item.key !== rule.key) }))}>删除规则</Button>
              </fieldset>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft((current) => ({ ...current, rules: [...current.rules, blankRule()] }))}>新增规则</Button>
            <div className="detail-actions">
              <Button type="button" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>取消</Button>
              <Button type="submit">{op.pending ? "处理中…" : draft.id ? "保存事件源" : "创建事件源"}</Button>
              <Button type="button" variant="ghost" onClick={() => void remove()}>{draft.id ? "删除" : "清空"}</Button>
            </div>
            {draft.id && (
              <div className="flex flex-wrap items-center gap-x-2 border-t border-[hsl(var(--border))] pt-2">
                <p className="tiny break min-w-0">Webhook {hookUrl(draft.id)}</p>
                <Button type="button" variant="quiet" size="sm" onClick={() => void regenerate()}>重新生成密钥</Button>
              </div>
            )}
          </form></fieldset> : selected ? <div className="section">
            <div className="pool-head"><strong>{selected.name}</strong><Button type="button" size="sm" variant="outline" onClick={() => { setDraft(fromSource(selected)); setEditing(true); }}>编辑事件源</Button></div>
            <dl className="read-values"><div><dt>来源类型</dt><dd>{selected.sourceType}</dd></div><div><dt>接收状态</dt><dd>{selected.enabled ? "启用" : "停用"}</dd></div><div><dt>路由规则</dt><dd>{selected.routingRules.length} 条</dd></div><div><dt>自动启动</dt><dd>{selected.autoStart ? "开启" : "关闭"}</dd></div></dl>
            <p className="tiny break">Webhook {hookUrl(selected.id)}</p>
          </div> : <p className="muted">新建事件源后，可在这里查看投递地址和路由设置。</p>}
        </section>
      </div>
      <IngestForm
        open={testing}
        sources={sources}
        projects={projects}
        templates={templates}
        onToggle={() => setTesting((value) => !value)}
        onResult={(status, taskId) => {
          notify(taskId ? message("eventDeliveryResultWithTask", status, taskId) : message("eventDeliveryResult", status));
          setTesting(false);
          load().catch((err: unknown) => setError(explainError(err)));
        }}
        onRefreshLog={() => load()}
      />
      <section className="panel">
        <h3>入站审计日志</h3>
        {events.length === 0 ? <p className="tiny">还没有入站事件。</p> : (
          <div className="table-wrap audit-log">
            <table className="list event-log">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>来源</th>
                  <th>外部键</th>
                  <th>类型</th>
                  <th>标题</th>
                  <th>处理</th>
                  <th>启动</th>
                  <th>错误</th>
                  <th>{t("eventRunSummary")}</th>
                  <th>任务</th>
                </tr>
              </thead>
              <tbody>
                {events.map((item) => (
                  <tr key={item.id}>
                    <td>{formatWhen(item.createdAt)}</td>
                    <td>{item.sourceType}</td>
                    <td className="break">{item.externalKey}</td>
                    <td>{item.eventType}</td>
                    <td className="break">{item.title}</td>
                    <td>{item.status}</td>
                    <td>{item.startStatus ?? "—"}</td>
                    <td className="break">{item.error || "—"}</td>
                    <td className="break">{item.runSummary?.summaryText || "—"}</td>
                    <td>{item.taskId ? <button type="button" className="linkish" onClick={() => { if (item.taskId) onOpenTask(item.taskId); }}>{item.taskId}</button> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Dialog open={reveal !== null} onOpenChange={(open) => { if (!open) setReveal(null); }} title="Webhook 密钥只显示这一次" description="请现在复制密钥并配置到外部系统。关闭后密钥不再回显，Webhook 地址可随时在事件源详情查看。">
        {reveal ? (
          <>
            <p className="break"><strong>Webhook 地址：</strong>{reveal.url}</p>
            {reveal.secret ? <p className="secret"><strong>Webhook 密钥：</strong>{reveal.secret}</p> : <p className="tiny">本次未生成新密钥。</p>}
          </>
        ) : null}
      </Dialog>
    </div>
  );
}

function IngestForm({
  open,
  sources,
  projects,
  templates,
  onToggle,
  onResult,
  onRefreshLog,
}: {
  open: boolean;
  sources: EventSourceDto[];
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  onToggle: () => void;
  onResult: (status: string, taskId?: string) => void;
  onRefreshLog: () => Promise<void>;
}) {
  const t = useTranslator();
  const [error, setError] = useState<string | null>(null);
  const [dryResult, setDryResult] = useState<string | null>(null);
  const op = usePending();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const dry = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("data-dry") === "1";
    const form = new FormData(event.currentTarget);
    const labels = splitList(String(form.get("labels") ?? ""));
    setError(null);
    const sourceId = String(form.get("sourceId") ?? "");
    const sourceTypeMode = String(form.get("sourceTypeMode") ?? "inherit");
    const customType = String(form.get("customType") ?? "").trim();
    if (sourceTypeMode === "inherit" && !sourceId) {
      setError("不绑定事件源时要指定来源类型，不能继承。");
      return;
    }
    if (sourceTypeMode === "custom" && !customType) {
      setError("自定义来源类型不能为空。");
      return;
    }
    const payloadText = String(form.get("payload") ?? "").trim();
    let payload: Record<string, unknown> | undefined;
    if (payloadText) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadText);
      } catch {
        setError("附加 payload 不是合法 JSON。");
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError("附加 payload 必须是 JSON 对象。");
        return;
      }
      payload = parsed as Record<string, unknown>;
    }
    const autoStartMode = String(form.get("autoStartMode") ?? "");
    const body: Record<string, unknown> = {
      sourceId: sourceId || null,
      externalKey: form.get("externalKey"),
      eventType: form.get("eventType"),
      title: form.get("title"),
      body: form.get("body") ?? "",
      externalUrl: form.get("externalUrl") ?? "",
      labels,
      projectId: form.get("projectId") || null,
      templateId: form.get("templateId") || null,
    };
    if (sourceTypeMode === "custom") body.sourceType = customType;
    else if (sourceTypeMode !== "inherit") body.sourceType = sourceTypeMode;
    if (String(form.get("deliveryId") ?? "").trim()) body.deliveryId = String(form.get("deliveryId")).trim();
    if (String(form.get("priority") ?? "").trim()) body.priority = String(form.get("priority")).trim();
    if (payload) body.payload = payload;
    if (autoStartMode === "true") body.autoStart = true;
    if (autoStartMode === "false") body.autoStart = false;
    if (!op.begin()) return;
    setDryResult(null);
    try {
      if (dry) {
        const result = await api.request<{ summaryText: string }>("/api/events/dry-run", { method: "POST", body: JSON.stringify(body) });
        setDryResult(result.summaryText);
        return;
      }
      const result = await api.request<{ status: string; task: { id: string } | null }>("/api/events/ingest", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onResult(result.status, result.task?.id);
    } catch (err) {
      setError(explainError(err));
      try {
        await onRefreshLog();
      } catch {
        // 刷新失败不覆盖已经展示的投递错误。
      }
    } finally { op.end(); }
  }
  return (
    <section className="panel">
      <button type="button" className="disclosure" aria-expanded={open} disabled={op.pending} onClick={() => { setError(null); onToggle(); }}>{open ? "收起手动模拟投递" : "手动模拟投递"}</button>
      {open ? (
        <form className="form-grid form-narrow" onSubmit={submit}>
          <Field label="事件源">
            <select name="sourceId" defaultValue="">
              <option value="">不绑定事件源</option>
              {sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <Field label="来源类型">
            <select name="sourceTypeMode" defaultValue="inherit">
              <option value="inherit">继承事件源类型</option>
              {PRESETS.map((item) => <option key={item} value={item}>{item}</option>)}
              <option value="custom">自定义</option>
            </select>
          </Field>
          <Field label="自定义类型（仅选自定义时填写）"><input name="customType" /></Field>
          <Field label="外部键"><input name="externalKey" required placeholder="jira:PROJ-1" /></Field>
          <Field label="投递号（选填）"><input name="deliveryId" placeholder="用来验证重放去重" /></Field>
          <Field label="事件类型"><input name="eventType" required defaultValue="issue" /></Field>
          <Field label="标题"><input name="title" required /></Field>
          <Field label="正文"><textarea name="body" /></Field>
          <Field label="外部链接"><input name="externalUrl" /></Field>
          <Field label="标签"><input name="labels" placeholder="folio, bug" /></Field>
          <Field label="优先级（选填）"><input name="priority" /></Field>
          <Field label="附加 payload（JSON 对象，选填）"><textarea name="payload" placeholder='{"department":"Alpha"}' /></Field>
          <Field label="项目">
            <select name="projectId" defaultValue="">
              <option value="">按规则或事件源</option>
              {projects.map((item) => <option key={item.id} value={item.id}>{projectOptionText(item.name, item.isDefault, t("defaultProjectMark"))}</option>)}
            </select>
          </Field>
          <Field label="模板">
            <select name="templateId" defaultValue="">
              <option value="">按规则或事件源</option>
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <Field label="自动启动">
            <select name="autoStartMode" defaultValue="">
              <option value="">继承源默认</option>
              <option value="true">开启</option>
              <option value="false">关闭</option>
            </select>
          </Field>
          {error ? <p className="note bad">{error}</p> : null}
          {dryResult ? <p className="note" role="status">{dryResult} {t("eventDryRunClean")}</p> : null}
          <div className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? "投递中…" : "投递"}</Button>
            <Button type="submit" data-dry="1" variant="outline" disabled={op.pending}>{op.pending ? t("eventDryRunWorking") : t("eventDryRun")}</Button>
            <Button type="button" variant="ghost" disabled={op.pending} onClick={onToggle}>取消</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function hookUrl(id: string): string {
  return `${window.location.origin}/api/hooks/events/${id}`;
}

function splitList(value: string): string[] {
  return value.split(/[,，、]/).map((item) => item.trim()).filter((item) => item.length > 0);
}

function blankRule(): RuleDraft {
  ruleSeq += 1;
  return { key: `rule_${ruleSeq}`, eventTypes: [], labelsAny: [], titleContains: "", priorities: [], payloadRows: [], catchAll: false, action: "create_or_update", projectId: "", templateId: "", autoStart: "" };
}

function blankSource(): SourceDraft {
  return { id: null, name: "", sourceType: "generic", customType: "", enabled: true, defaultProjectId: "", defaultTemplateId: "", autoStart: false, rules: [] };
}

function fromSource(source: EventSourceDto): SourceDraft {
  return {
    id: source.id,
    name: source.name,
    sourceType: PRESETS.includes(source.sourceType) ? source.sourceType : "custom",
    customType: PRESETS.includes(source.sourceType) ? "" : source.sourceType,
    enabled: source.enabled,
    defaultProjectId: source.defaultProjectId ?? "",
    defaultTemplateId: source.defaultTemplateId ?? "",
    autoStart: source.autoStart,
    rules: source.routingRules.map(fromRule),
  };
}

function fromRule(rule: RoutingRule): RuleDraft {
  ruleSeq += 1;
  const match = rule.match;
  const catchAll = !match || !(
    match.eventTypes?.length
    || match.labelsAny?.length
    || match.titleContains
    || match.priorities?.length
    || (match.payloadEquals && Object.keys(match.payloadEquals).length > 0)
  );
  return {
    key: `rule_${ruleSeq}`,
    eventTypes: match?.eventTypes ? [...match.eventTypes] : [],
    labelsAny: match?.labelsAny ? [...match.labelsAny] : [],
    titleContains: match?.titleContains ?? "",
    priorities: match?.priorities ? [...match.priorities] : [],
    payloadRows: payloadRowsFrom(match?.payloadEquals ?? null),
    catchAll,
    action: rule.action ?? "create_or_update",
    projectId: rule.projectId ?? "",
    templateId: rule.templateId ?? "",
    autoStart: rule.autoStart === undefined ? "" : rule.autoStart ? "true" : "false",
  };
}

function rulePayload(rule: RuleDraft): { rule: RoutingRule } | { error: string } {
  const next: RoutingRule = { action: rule.action };
  if (!rule.catchAll) {
    const match: NonNullable<RoutingRule["match"]> = {};
    const eventTypes = cleanTokens(rule.eventTypes);
    const labelsAny = cleanTokens(rule.labelsAny);
    const priorities = cleanTokens(rule.priorities);
    const payload = payloadRecord(rule.payloadRows);
    if (typeof payload === "string") return { error: payload };
    if (eventTypes.length) match.eventTypes = eventTypes;
    if (labelsAny.length) match.labelsAny = labelsAny;
    if (rule.titleContains.trim()) match.titleContains = rule.titleContains.trim();
    if (priorities.length) match.priorities = priorities;
    if (payload) match.payloadEquals = payload;
    if (Object.keys(match).length === 0) {
      return { error: "未填写匹配条件。请至少添加一条条件，或勾选「无条件兜底匹配（Catch-all）」。" };
    }
    next.match = match;
  }
  if (rule.projectId) next.projectId = rule.projectId;
  if (rule.templateId) next.templateId = rule.templateId;
  if (rule.autoStart === "true") next.autoStart = true;
  if (rule.autoStart === "false") next.autoStart = false;
  return { rule: next };
}

function updateRule(setDraft: (value: SourceDraft | ((current: SourceDraft) => SourceDraft)) => void, key: string, patch: Partial<RuleDraft>) {
  setDraft((current) => ({ ...current, rules: current.rules.map((rule) => rule.key === key ? { ...rule, ...patch } : rule) }));
}

function cleanTokens(values: string[]): string[] {
  return values.map((item) => item.trim()).filter((item) => item.length > 0);
}

function payloadRowsFrom(record: Record<string, string | number | boolean> | null): PayloadRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    key,
    valueType: typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string",
    value: typeof value === "boolean" ? (value ? "true" : "false") : String(value),
  }));
}

function payloadRecord(rows: PayloadRow[]): Record<string, string | number | boolean> | null | string {
  const filled = rows.filter((row) => row.key.trim() !== "" || row.value.trim() !== "");
  if (filled.length === 0) return null;
  const record: Record<string, string | number | boolean> = {};
  const seen = new Set<string>();
  for (const row of filled) {
    const key = row.key.trim();
    if (!key) return "payload 条件要有键。";
    if (seen.has(key)) return `payload 键「${key}」重复。`;
    seen.add(key);
    if (row.valueType === "number") {
      const trimmed = row.value.trim();
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed) || !Number.isFinite(Number(trimmed))) return `payload「${key}」不是合法数字。`;
      record[key] = Number(trimmed);
    } else if (row.valueType === "boolean") {
      if (row.value !== "true" && row.value !== "false") return `payload「${key}」要选择 true 或 false。`;
      record[key] = row.value === "true";
    } else {
      record[key] = row.value;
    }
  }
  return record;
}

function TokenList({ label, values, onChange }: { label: string; values: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState("");
  return (
    <Field label={label}>
      <div className="stack">
        {values.length > 0 ? (
      <div className="token-editor">
        {values.map((item, index) => (
          <span key={`${index}:${item}`} className="chip">
            {item}
            <button type="button" aria-label={`删除${label} ${item}`} onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}>×</button>
          </span>
        ))}
      </div>
        ) : null}
        <div className="inline-add">
        <input aria-label={`${label}新值`} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          const next = draft.trim();
          if (!next) return;
          onChange([...values, next]);
          setDraft("");
        }} />
        <button type="button" onClick={() => {
          const next = draft.trim();
          if (!next) return;
          onChange([...values, next]);
          setDraft("");
        }}>添加</button>
      </div>
      </div>
    </Field>
  );
}

function PayloadEditor({ rows, onChange }: { rows: PayloadRow[]; onChange: (next: PayloadRow[]) => void }) {
  function patch(index: number, next: Partial<PayloadRow>) {
    onChange(rows.map((row, itemIndex) => itemIndex === index ? { ...row, ...next } : row));
  }
  return (
    <Field label="payload 相等">
      <div className="stack">
        {rows.map((row, index) => (
          <div key={index} className="payload-row">
            <input aria-label={`payload 键 ${index + 1}`} value={row.key} onChange={(event) => patch(index, { key: event.target.value })} />
            <select aria-label={`payload 类型 ${index + 1}`} value={row.valueType} onChange={(event) => {
              const valueType = event.target.value as PayloadRow["valueType"];
              const value = valueType === "boolean" && row.value !== "true" && row.value !== "false" ? "true" : row.value;
              patch(index, { valueType, value });
            }}>
              <option value="string">文本</option>
              <option value="number">数字</option>
              <option value="boolean">布尔</option>
            </select>
            {row.valueType === "boolean" ? (
              <select aria-label={`payload 值 ${index + 1}`} value={row.value === "false" ? "false" : "true"} onChange={(event) => patch(index, { value: event.target.value })}>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <input aria-label={`payload 值 ${index + 1}`} value={row.value} onChange={(event) => patch(index, { value: event.target.value })} />
            )}
            <button type="button" aria-label={`删除 payload ${row.key || index + 1}`} onClick={() => onChange(rows.filter((_, itemIndex) => itemIndex !== index))}>×</button>
          </div>
        ))}
        <button type="button" onClick={() => onChange([...rows, { key: "", valueType: "string", value: "" }])}>添加</button>
      </div>
    </Field>
  );
}
