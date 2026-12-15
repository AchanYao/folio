import type { DispatchState, NormalizedAgent, RunStatus } from "./dto/connection.js";
import type { TaskStatus } from "./vocab.js";

export function gateDispatch(
  agent: Pick<NormalizedAgent, "status" | "activeTurn" | "pendingPermissions">,
  allowInterrupt: boolean,
):
  | { ok: true; behavior: "steer" | "interrupt" }
  | { ok: false; state: DispatchState; message: string } {
  if (agent.pendingPermissions.length > 0) {
    return {
      ok: false,
      state: "rejected_permission",
      message: "这个会话有待处理的权限请求。请在 Paseo 里处理。Folio 不会代为批准，也没有发送新的提示。",
    };
  }
  if (agent.status === "unknown") {
    return {
      ok: false,
      state: "rejected_unsafe",
      message: "会话状态不在已知集合里，没有发送。",
    };
  }
  if (agent.status === "closed") {
    return { ok: false, state: "rejected_closed", message: "这个会话已关闭，没有发送。" };
  }
  const busy = agent.status === "running" || agent.status === "initializing" || agent.activeTurn != null;
  if (busy && !allowInterrupt) {
    return {
      ok: false,
      state: "rejected_busy",
      message: "这个代理正在执行，没有发送，以免打断当前回合。",
    };
  }
  if (busy && allowInterrupt) return { ok: true, behavior: "interrupt" };
  return { ok: true, behavior: "steer" };
}

export function mapRunResult(result: {
  status: RunStatus;
  error: string | null;
  lastMessage: string | null;
}): {
  dispatchState: Extract<DispatchState, "turn_finished" | "error" | "permission" | "timeout">;
  taskStatus: TaskStatus | null;
  activity: string;
} {
  switch (result.status) {
    case "idle":
      return {
        dispatchState: "turn_finished",
        taskStatus: "awaiting_review",
        activity: "回合已结束，任务进入待验收。运行时结束还不是验收通过。",
      };
    case "permission":
      return {
        dispatchState: "permission",
        taskStatus: "blocked",
        activity: result.error
          ? `Paseo 权限请求待处理：${result.error}。请在 Paseo 里批准或拒绝，Folio 不会代为同意。`
          : "Paseo 有待处理的权限请求。请在 Paseo 里批准或拒绝，Folio 不会代为同意。",
      };
    case "error":
      return {
        dispatchState: "error",
        taskStatus: "blocked",
        activity: result.error ? `代理回合失败，任务改为受阻。${result.error}` : "代理回合失败，任务改为受阻。",
      };
    case "timeout":
      return {
        dispatchState: "timeout",
        taskStatus: null,
        activity: "等待回合超时。代理可能仍在运行。这次等待没有取消它，也没有把任务标成完成。",
      };
  }
}

const SENT: ReadonlySet<DispatchState> = new Set([
  "running",
  "turn_finished",
  "permission",
  "error",
  "timeout",
  "unknown",
]);

export function alreadySent(state: DispatchState): boolean {
  return SENT.has(state);
}

export function buildDispatchPrompt(input: {
  taskId: string;
  title: string;
  projectName: string;
  description: string;
  nextAction: string;
  acceptanceCriteria: string;
  apiBase: string;
}): string {
  return [
    `[Folio] ${input.title}`,
    `Project: ${input.projectName}`,
    `Task ID: ${input.taskId}`,
    "",
    "Description",
    input.description.trim() || "None",
    "",
    "Next action",
    input.nextAction.trim() || "None",
    "",
    "Acceptance criteria (a human accepts the work; do not mark the task done)",
    input.acceptanceCriteria.trim() || "None",
    "",
    `If a human has issued you a Folio agent token, you can report progress and artifacts to ${input.apiBase} and submit the work for review.`,
    "Do not request or guess any endpoint to mark the task done. Leave permission requests in Paseo for a human to handle.",
  ].join("\n");
}
