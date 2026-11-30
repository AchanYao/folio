import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useState } from "react";
import type { StageRunDto, TaskStageDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { formatWhen } from "@/lib/format";
import { RUN_STATUS_LABEL, STAGE_KIND_LABEL, STAGE_STATUS_LABEL } from "@/lib/labels";

export function Pipeline({
  stages,
  runs,
  currentStageId,
  currentRunId,
  featuredErrorRunId,
  autoRejectCount,
  onSavePolicy,
  currentLabel,
}: {
  currentLabel?: string;
  stages: TaskStageDto[];
  runs: StageRunDto[];
  currentStageId: string | null;
  currentRunId: string | null;
  featuredErrorRunId?: string | null;
  autoRejectCount: number;
  onSavePolicy: (stageId: string, body: { maxRejects: number; defaultRejectPosition: number | null; allowAgentEditTask: boolean }) => Promise<void>;
}) {
  const [openId, setOpenId] = useState<string | null>(currentStageId ?? stages[0]?.id ?? null);
  const open = stages.find((stage) => stage.id === openId) ?? stages.find((stage) => stage.id === currentStageId) ?? stages[0];
  if (!open) return null;
  const attempts = runs.filter((run) => run.taskStageId === open.id).sort((a, b) => b.attempt - a.attempt);
  const latest = attempts[0];
  const current = open.id === currentStageId;
  const featured = current ? attempts.find((run) => run.id === currentRunId && run.id !== featuredErrorRunId) : latest;
  const history = attempts.filter((run) => run.id !== featured?.id);
  const target = stages.find((stage) => stage.position === open.defaultRejectPosition);
  return (
    <section className="console-frame" aria-label="流程运行">
      <header className="console-top"><strong>流程运行</strong><span className="tiny">{stages.length} 个阶段</span></header>
      <div className="console-grid">
        <nav className="console-index" aria-label="流程阶段">
          <p className="console-label">流程阶段</p>
          {stages.map((stage) => (
            <button key={stage.id} type="button" aria-current={stage.id === currentStageId ? "step" : undefined} aria-pressed={stage.id === open.id} aria-label={`${stage.position + 1}. ${stage.name} · ${(stage.id === currentStageId && currentLabel ? currentLabel : STAGE_STATUS_LABEL[stage.status])}${stage.id === currentStageId ? " · 当前阶段" : ""}`} onClick={() => setOpenId(stage.id)}>
              <span className="stage-index" aria-hidden="true">{stage.status === "delivered" ? "✓" : number(stage.position + 1)}</span>
              <span><strong>{stage.name}</strong><small>{(stage.id === currentStageId && currentLabel ? currentLabel : STAGE_STATUS_LABEL[stage.status])}{stage.id === currentStageId ? " · 当前阶段" : ""}</small></span>
            </button>
          ))}
        </nav>
        <article className="console-body" key={open.id}>
          <p className="console-label">阶段 {number(open.position + 1)} / {number(stages.length)}&#x3000;·&#x3000;{STAGE_KIND_LABEL[open.kind]}</p>
          <h3>{open.name}</h3>
          {(!current || featured) && <div className="run-result" data-kind={featured?.status}>
            <div className="chips"><strong>{featured ? `${current ? "当前尝试" : "最近一次运行"} · ${RUN_STATUS_LABEL[featured.status]}` : "尚未运行"}</strong>{featured && <span className="tiny">第 {featured.attempt} 次尝试 · {formatWhen(featured.finishedAt ?? featured.startedAt)}</span>}</div>
            {featured && <><p className="break">{featured.error || featured.deliverySummary || featured.lastMessage}</p><details><summary>运行信息</summary><RunInfo run={featured} omit={featured.error || featured.deliverySummary || featured.lastMessage} /></details></>}
          </div>}
          <div className="console-block"><header><h4>历史运行</h4><small>{history.length} 次</small></header>
            {history.length === 0 && <p className="tiny">暂无历史尝试。</p>}
            {history.map((run) => <details className="history-run" key={run.id}><summary><span className="mono">#{number(run.attempt)}</span>&#x3000;{RUN_STATUS_LABEL[run.status]}&#x3000;<span className="tiny">{run.provider}</span></summary><RunInfo run={run} omit={run.id === featuredErrorRunId ? run.error : null} /></details>)}
          </div>
          {open.kind === "agent" && <PolicySection stage={open} stages={stages} used={autoRejectCount} target={target?.name} onSave={onSavePolicy} />}
        </article>
      </div>
    </section>
  );
}

function number(value: number) { return String(value).padStart(2, "0"); }

function RunInfo({ run, omit }: { run: StageRunDto; omit?: string | null }) {
  return <div className="run-info">
    <div className="kv"><span>Provider</span><span className="mono break">{run.provider || "—"}</span><span>Agent</span><span className="break">{run.paseoAgentTitle} {run.paseoAgentId || "—"} {run.paseoAgentId && <button type="button" className="linkish" onClick={() => void copyText(run.paseoAgentId!)}>复制</button>}</span></div>
    {run.wakeAt && <p>预计唤醒 {formatWhen(run.wakeAt)}（{run.wakeAt}）</p>}
    {run.fallbackHistory.map((item, i) => <p className="break" key={i}>{item.fromProvider} → {item.toProvider} · {item.mode === "in_place" ? "原地" : "重建"} · {item.reason} · {formatWhen(item.switchedAt)}</p>)}
    {[...new Set([run.deliverySummary, run.lastMessage, run.error])].filter((value) => value && value !== omit).map((value) => <p className="break" key={value}>{value}</p>)}
  </div>;
}

type PolicyProps = {
  stage: TaskStageDto; stages: TaskStageDto[]; used: number;
  onSave: (stageId: string, body: { maxRejects: number; defaultRejectPosition: number | null; allowAgentEditTask: boolean }) => Promise<void>;
};
function PolicySection({target, ...props}: PolicyProps & {target?: string}) {
  const [editing, setEditing] = useState(false);
  return <section className="console-block"><header><h4>阶段策略</h4>{!editing && <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>编辑策略</Button>}</header>
    {editing ? <StagePolicy {...props} onClose={() => setEditing(false)} /> : <dl className="read-values"><div><dt>编辑任务正文</dt><dd>{props.stage.allowAgentEditTask ? "允许" : "不允许"}</dd></div><div><dt>自动打回</dt><dd>已用 {props.used} / {props.stage.maxRejects} 次</dd></div><div><dt>默认打回目标</dt><dd>{target ?? "未指定"}</dd></div></dl>}
  </section>;
}

function StagePolicy({
  stage,
  stages,
  used,
  onSave,
  onClose,
}: PolicyProps & {onClose: () => void}) {
  const [editTask, setEditTask] = useState(stage.allowAgentEditTask);
  const [maxRejects, setMaxRejects] = useState(stage.maxRejects);
  const [target, setTarget] = useState<number | null>(stage.defaultRejectPosition);
  const [error, setError] = useState<string | null>(null);
  const op = usePending();
  const earlier = stages.filter((item) => item.position < stage.position);
  const selected = earlier.some((item) => item.position === target) ? String(target) : "";
  return (
    <form className="form-grid" onSubmit={(event) => {
      event.preventDefault();
      if (!Number.isInteger(maxRejects) || maxRejects < 1 || maxRejects > 20) {
        setError("自动打回上限必须是 1 到 20 的整数。");
        return;
      }
      if (!op.begin()) return;
      setError(null);
      void onSave(stage.id, { maxRejects, defaultRejectPosition: selected === "" ? null : Number(selected), allowAgentEditTask: editTask })
        .then(() => { notify("阶段策略已保存"); onClose(); })
        .catch((err: unknown) => setError(err instanceof Error ? err.message : "保存失败"))
        .finally(op.end);
    }}>
      <p className="tiny">已用 {used} / {stage.maxRejects}</p>
      <label className="tiny"><input type="checkbox" checked={editTask} onChange={(event) => setEditTask(event.target.checked)} /> 允许阶段 Agent 编辑任务需求正文（标题、说明、验收标准）</label>
      <Field label="自动打回上限">
        <input aria-label="自动打回上限" type="number" min={1} max={20} value={maxRejects} onChange={(event) => {
          const next = Number(event.target.value);
          if (Number.isInteger(next)) setMaxRejects(next);
        }} />
      </Field>
      <Field label="默认打回目标">
        <select aria-label="默认打回目标" value={selected} onChange={(event) => setTarget(event.target.value === "" ? null : Number(event.target.value))}>
          <option value="">未指定</option>
          {earlier.map((item) => <option key={item.id} value={item.position}>{item.position + 1}. {item.name}</option>)}
        </select>
      </Field>
      {error ? <p className="note bad">{error}</p> : null}
      <div className="detail-actions"><Button type="submit" size="sm" disabled={op.pending}>{op.pending ? "保存中…" : "保存阶段策略"}</Button><Button type="button" size="sm" variant="ghost" disabled={op.pending} onClick={onClose}>取消</Button></div>
    </form>
  );
}
