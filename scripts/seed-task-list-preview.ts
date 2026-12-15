import assert from "node:assert/strict";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { openFolio } from "../server/open.js";

const requested = process.env.DESK_DATA_DIR?.trim();
assert.ok(requested, "Set DESK_DATA_DIR to an empty demo directory outside the repository.");
const dataDir = realpathSync(requested);
const repository = realpathSync(path.resolve(import.meta.dirname, ".."));
assert.ok(path.basename(dataDir) === "demo" && dataDir !== repository &&
  !dataDir.startsWith(`${repository}${path.sep}`) && !readdirSync(dataDir).length,
  "DESK_DATA_DIR must be an empty demo directory outside the repository.");

const desk = openFolio({ DESK_DEMO: "1", DESK_DATA_DIR: dataDir });
try {
  const flow = desk.store.tasks.listTasks({}).find((task) => task.status === "awaiting_review" && task.external_ref);
  assert.ok(flow, "Expected the demo task with workflow progress and an external reference.");
  const project = desk.store.tasks.getProject(flow.project_id);
  assert.ok(project);
  const updated_at = new Date(Date.parse(flow.updated_at) + 60_000).toISOString();
  desk.store.transaction(() => {
    desk.store.tasks.updateProject(project.id, {
      name: "跨团队交付与质量复核 · Cross-team delivery and release verification", summary: project.summary, updated_at,
    });
    desk.store.tasks.updateTask(flow.id, {
      title: "逐项核对跨团队交付记录并同步本轮复核结论 · Review cross-team delivery records and share the verification results",
      next_action: "完成本轮交付复核后，逐项检查相关记录并确认下一位负责人。".repeat(5) +
        " Check the supporting evidence and record the next action before sending the results for review.".repeat(3),
      updated_at,
    });
    // External refs are immutable through the task edit path; lengthen this demo fixture only.
    desk.store.db.prepare("UPDATE tasks SET external_ref = ? WHERE id = ?")
      .run("github:github:example/folio#128-preview-0001-with-a-long-unbroken-reference-suffix", flow.id);
    for (const [status, title] of [["in_progress", "整理本轮交付记录"], ["closed", "已关闭的预览任务"]] as const) {
      desk.store.tasks.insertTask({
        id: `tsk_list_preview_${status}`, project_id: project.id, title, status,
        description: "Task list layout preview", owner_type: "human", owner_name: "负责人", owner_agent_key: null,
        reviewer_name: "", next_action: "", acceptance_criteria: "", created_at: flow.created_at, updated_at: flow.updated_at,
      });
    }
  });
  console.log(`[folio] Demo preview: ${dataDir}`);
} finally {
  await desk.close();
}
