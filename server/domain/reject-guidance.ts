import { rejectHardLimit } from "@shared/reject-policy.js";
import type { TaskRow } from "../store/tasks.js";

export function rejectLimitGuidance(task: TaskRow, canUseFolio: boolean, canReject: boolean): string {
  const { auto_reject_count: count, max_rejects: softLimit } = task;
  if (count < softLimit) return "";
  const hardLimit = rejectHardLimit(softLimit);
  const limitReached = count >= hardLimit;
  const state = limitReached
    ? `[IMPORTANT — REJECT THRESHOLD REACHED]\nThis task has been sent back ${count} times (guidance threshold: ${softLimit}; hard limit: ${hardLimit}). Automatic send-backs have reached the hard limit. Leave the decision to a human.`
    : `[IMPORTANT — REJECT THRESHOLD REACHED]\nThis task has been sent back ${count} times (guidance threshold: ${softLimit}; hard limit: ${hardLimit}). Once the count reaches ${hardLimit}, the next valid automatic send-back is blocked and handed to a human.`;
  if (task.reject_limit_prompt.trim()) return `${state}\n${task.reject_limit_prompt}`;

  const review = "Change your approach now. Before doing more rework, read the previous send-back comments and deliveries. Determine whether the implementation fell short or whether the requirements, design, or acceptance criteria conflict or lack information. Do not repeat the same local fixes.";
  const handoff = canUseFolio
    ? "record the points of agreement, the evidence for each disagreement, and the open questions in a task comment"
    : "report the points of agreement, the evidence for each disagreement, and the open questions in your reply if you cannot comment on the task";
  const reviseUpstream = !limitReached && canUseFolio && canReject
    ? "Prefer using reject_stage to send the task back to the upstream stage that owns the decision. If it cannot be resolved there or the send-back is unavailable, stop and ask for human review."
    : "Ask a human to confirm the upstream decision rather than guessing.";
  const stop = canUseFolio ? "Then stop without calling deliver_stage." : "Then stop without delivering this stage.";
  return `${state}\n${review}\nIf the scope is unclear or upstream definitions conflict: ${reviseUpstream} When handing off to a human, ${handoff}. ${stop}`;
}
