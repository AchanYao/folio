import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { TaskStatus } from "../shared/vocab.js";
import { openFolio } from "../server/open.js";

const requested = process.env.DESK_DATA_DIR?.trim();
if (!requested) throw new Error("请将 DESK_DATA_DIR 指向仓库外新建的空目录（mktemp -d）。");
const dataDir = realpathSync(requested);
const repository = realpathSync(path.resolve(import.meta.dirname, ".."));
if (dataDir === repository || dataDir.startsWith(`${repository}${path.sep}`) || readdirSync(dataDir).length) {
  throw new Error("DESK_DATA_DIR 必须是仓库外的空目录。");
}

const desk = openFolio({ DESK_DATA_DIR: dataDir });
const projectId = "prj_board_preview";
const sha = "0123456789abcdef0123456789abcdef01234567";
const identifier = "BoardRegressionLongUnbrokenIdentifier".repeat(3);
const ref = `PREVIEW-${"1234567890".repeat(10)}`;

function addTask(id: string, status: TaskStatus, title: string, nextAction: string, order: number, externalRef?: string) {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, -order)).toISOString();
  desk.store.tasks.insertTask({
    id: `tsk_board_${id}`, project_id: projectId, title, status,
    description: status === "done" ? "Board history fixture" : "看板布局回归夹具",
    owner_type: "human", owner_name: "负责看板布局回归的验收人员 Preview Owner", owner_agent_key: null,
    reviewer_name: "", next_action: nextAction, acceptance_criteria: "", external_ref: externalRef,
    created_at: timestamp, updated_at: timestamp,
    completed_at: status === "done" ? timestamp : null,
  });
}

try {
  const timestamp = new Date().toISOString();
  desk.store.tasks.insertProject({
    id: projectId, name: "看板布局回归 Board Layout Preview", summary: "", created_at: timestamp, updated_at: timestamp,
  });
  addTask("backlog", "backlog", "待办样例", "梳理下一步。", 0);
  addTask("middle", "in_progress", identifier,
    `${sha} https://example.test/${identifier}${" 回读变更并核对交付记录。".repeat(16)}`, 0, ref);
  addTask("closed", "closed", "已关闭样例 · Closed fixture", "", 0);
  addTask("closed_old", "closed", "旧关闭 · ClosedNeedle", "", 45);
  addTask("title", "done", identifier, "验证长标题的全部字符都能折行。", 1);
  addTask("next", "done", "长下一步 · Preview SHA", sha, 2);
  addTask("chip", "done", "长引用 · External ref", "验证长引用完整可读。", 3, ref);
  for (let i = 4; i <= 43; i++) {
    addTask(`done_${i}`, "done", `已完成 ${i} · Board preview`, "回读结果并核对交付记录。", i);
  }
  addTask("last", "done", "旧任务 · HistoryNeedle", "验证预览外历史可回查。", 44);
  desk.store.tasks.updateTask("tsk_board_last", { next_action: "近期改过属性", updated_at: "2026-02-01T00:00:00.000Z" });
  const stampClosed = (id: string, order: number, updatedAt?: string) => {
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, -order)).toISOString();
    desk.store.tasks.updateTask(`tsk_board_${id}`, {
      closed_at: timestamp,
      closed_by: "Preview Owner",
      close_reason: "布局回归：决定不做",
      updated_at: updatedAt ?? timestamp,
    });
  };
  stampClosed("closed", 0);
  stampClosed("closed_old", 45, "2026-03-01T00:00:00.000Z");
  console.log(`[folio] 预览库：${dataDir}；无需口令。`);
} finally {
  await desk.close();
}
