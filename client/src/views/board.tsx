import { STATUS_HINT, STATUS_LABEL, TASK_STATUSES, isTaskStatus, type AgentIdentityDto, type ProjectDto, type TaskDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { workflowChip } from "@/lib/labels";

export function Board({
  tasks,
  projects,
  identities,
  projectId,
  status,
  owner,
  query,
  mode,
  activeId,
  phase,
  error,
  onProject,
  onStatus,
  onOwner,
  onMode,
  onOpen,
  onClearQuery,
  onClearFilters,
  onRetry,
}: {
  tasks: TaskDto[];
  projects: ProjectDto[];
  identities: AgentIdentityDto[];
  projectId: string;
  status: string;
  owner: string;
  query: string;
  mode: "board" | "list";
  activeId: string | null;
  phase: "loading" | "ready" | "error";
  error: string | null;
  onProject: (id: string) => void;
  onStatus: (status: string) => void;
  onOwner: (owner: string) => void;
  onMode: (mode: "board" | "list") => void;
  onOpen: (id: string, trigger?: HTMLElement | null) => void;
  onClearQuery: () => void;
  onClearFilters: () => void;
  onRetry: () => void;
}) {
  const projectName = projects.find((project) => project.id === projectId)?.name;
  const ownerName = owner === "human" ? "人" : identities.find((identity) => identity.agentKey === owner)?.displayName;
  const filters = [
    query.trim() ? { id: "q", label: `搜索 ${query.trim()}`, clear: onClearQuery } : null,
    projectId ? { id: "project", label: projectName ?? "项目", clear: () => onProject("") } : null,
    status ? { id: "status", label: isTaskStatus(status) ? STATUS_LABEL[status] : status, clear: () => onStatus("") } : null,
    owner ? { id: "owner", label: ownerName ?? "负责人", clear: () => onOwner("") } : null,
  ].filter((item): item is { id: string; label: string; clear: () => void } => item !== null);
  const filtered = filters.length > 0;
  const updating = phase === "loading" && tasks.length > 0;

  return (
    <div className={mode === "list" ? "page-wrap wide" : "page-wrap lanes"}>
      <header className="page-head">
        <div>
          <h2>任务</h2>
          <p>看板看位置。有流程的任务按模板阶段推进和结束。</p>
        </div>
        <div className="seg" role="group" aria-label="任务视图">
          <button type="button" aria-pressed={mode === "board"} onClick={() => onMode("board")}>看板</button>
          <button type="button" aria-pressed={mode === "list"} onClick={() => onMode("list")}>列表</button>
        </div>
      </header>
      <div className="toolbar">
        <select aria-label="项目" value={projectId} onChange={(event) => onProject(event.target.value)}>
          <option value="">全部项目</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <select aria-label="状态" value={status} onChange={(event) => onStatus(event.target.value)}>
          <option value="">全部状态</option>
          {TASK_STATUSES.map((item) => <option key={item} value={item}>{STATUS_LABEL[item]}</option>)}
        </select>
        <select aria-label="负责人" value={owner} onChange={(event) => onOwner(event.target.value)}>
          <option value="">全部负责人</option>
          <option value="human">人</option>
          {identities.map((identity) => <option key={identity.agentKey} value={identity.agentKey}>{identity.displayName}</option>)}
        </select>
      </div>
      <div className="filter-bar">
        <p className="tiny" role="status">{updating ? "正在更新…" : phase === "loading" ? "正在读取任务…" : `${tasks.length} 条任务`}</p>
        {filters.map((filter) => (
          <button key={filter.id} type="button" className="chip chip-remove" onClick={filter.clear} aria-label={`移除筛选 ${filter.label}`}>
            {filter.label}
            <span aria-hidden="true">×</span>
          </button>
        ))}
        {filters.length > 1 ? <button type="button" className="linkish" onClick={onClearFilters}>清除筛选</button> : null}
      </div>
      {error && tasks.length > 0 ? (
        <p className="note bad">{error} <button type="button" className="linkish" onClick={onRetry}>重试</button></p>
      ) : null}
      {tasks.length === 0 ? (
        <div className="empty">
          {phase === "error" ? (
            <>
              <h2>任务没有读到</h2>
              <p>{error ?? "列表请求失败。"}</p>
              <Button type="button" variant="outline" onClick={onRetry}>重试</Button>
            </>
          ) : phase === "loading" ? (
            <>
              <h2>正在读取任务…</h2>
              <p>筛选和搜索结果会显示在这里。</p>
            </>
          ) : filtered ? (
            <>
              <h2>没有匹配的任务</h2>
              <p>当前筛选没有结果。去掉条件后会回到完整列表，也可以新建一条。</p>
              <Button type="button" variant="outline" onClick={onClearFilters}>清除筛选</Button>
            </>
          ) : (
            <>
              <h2>这个范围内没有任务</h2>
              <p>换个筛选，或新建一条。把下一步和验收标准写上，后面才不用追问做到哪了。</p>
            </>
          )}
        </div>
      ) : mode === "list" ? (
        <div className="table-wrap">
          <table className="list">
            <thead>
              <tr>
                <th>状态</th>
                <th>任务</th>
                <th>负责人</th>
                <th>下一步</th>
                <th>更新</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => (
                <tr
                  key={task.id}
                  data-active={task.id === activeId}
                  data-task-id={task.id}
                  tabIndex={0}
                  aria-label={task.title}
                  onClick={(event) => onOpen(task.id, event.currentTarget)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onOpen(task.id, event.currentTarget);
                  }}
                >
                  <td><span className="chip" data-kind={task.status}>{STATUS_LABEL[task.status]}</span></td>
                  <td>
                    <div className="row-title">{task.title}</div>
                    <TaskMarks task={task} project />
                  </td>
                  <td>{task.ownerName}</td>
                  <td>{task.nextAction || "—"}</td>
                  <td>{formatWhen(task.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="board" aria-busy={phase === "loading"}>
          {TASK_STATUSES.map((column) => {
            const items = tasks.filter((task) => task.status === column);
            return (
              <section key={column} className="column" aria-label={STATUS_LABEL[column]}>
                <header>
                  <strong>{STATUS_LABEL[column]}</strong>
                  <span>{items.length}</span>
                </header>
                <p className="tiny">{STATUS_HINT[column]}</p>
                <div className="cards">
                  {items.length === 0 ? <p className="column-empty">没有任务</p> : null}
                  {items.map((task) => (
                    <button key={task.id} type="button" className="task-card" data-active={task.id === activeId} data-task-id={task.id} onClick={(event) => onOpen(task.id, event.currentTarget)}>
                      <div className="task-card-top">
                        <span className="tiny">{task.projectName}</span>
                        <span className="tiny">{task.ownerName}</span>
                      </div>
                      <h3>{task.title}</h3>
                      {task.nextAction ? <p className="task-next">{task.nextAction}</p> : null}
                      <TaskMarks task={task} />
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TaskMarks({ task, project = false }: { task: TaskDto; project?: boolean }) {
  const flow = workflowChip(task);
  const external = task.externalRef || (task.externalUrl ? "外部" : "");
  if (!project && !flow && !external && !task.linkCount) return null;
  return (
    <div className="chips">
      {project ? <span className="tiny">{task.projectName}</span> : null}
      {flow ? <span className="chip" data-kind={task.workflowState}>{flow}</span> : null}
      {external ? <span className="chip">{external}</span> : null}
      {task.linkCount ? <span className="tiny">关联 {task.linkCount}</span> : null}
    </div>
  );
}
