import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { TaskStatus } from "../shared/types.js";
import { openDesk } from "../server/open.js";

const requested = process.env.DESK_DATA_DIR?.trim();
if (!requested) throw new Error("请将 DESK_DATA_DIR 指向仓库外新建的空目录（mktemp -d）。");
const dataDir = realpathSync(requested);
const repository = realpathSync(path.resolve(import.meta.dirname, ".."));
if (dataDir === repository || dataDir.startsWith(`${repository}${path.sep}`) || readdirSync(dataDir).length) {
  throw new Error("DESK_DATA_DIR 必须是仓库外的空目录。");
}

const desk = openDesk({ DESK_DATA_DIR: dataDir });
const projectId = "prj_board_preview";
const sha = "0123456789abcdef0123456789abcdef01234567";
const identifier = "BoardRegressionLongUnbrokenIdentifier".repeat(3);
const ref = `PREVIEW-${"1234567890".repeat(10)}`;

function addTask(id: string, status: TaskStatus, title: string, nextAction: string, order: number, externalRef?: string) {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, -order)).toISOString();
  desk.store.insertTask({
    id: `tsk_board_${id}`, project_id: projectId, title, status, description: "看板布局回归夹具",
    owner_type: "human", owner_name: "负责看板布局回归的验收人员 Preview Owner", owner_agent_key: null,
    reviewer_name: "", next_action: nextAction, acceptance_criteria: "", external_ref: externalRef,
    created_at: timestamp, updated_at: timestamp,
  });
}

try {
  const timestamp = new Date().toISOString();
  desk.store.insertProject({
    id: projectId, name: "看板布局回归 Board Layout Preview", summary: "", created_at: timestamp, updated_at: timestamp,
  });
  addTask("backlog", "backlog", "待办样例", "梳理下一步。", 0);
  addTask("middle", "in_progress", identifier, `验证 ${sha} 并保留原有两行省略。`, 0, ref);
  for (let i = 1; i <= 21; i++) {
    addTask(`done_${i}`, "done", `已完成 ${i} · Board preview`, "回读结果并核对交付记录。", i);
  }
  addTask("title", "done", identifier, "验证长标题的全部字符都能折行。", 22);
  addTask("next", "done", "长下一步 · Preview SHA",
    `${sha} https://example.test/${identifier}${" 回读变更并核对交付记录。".repeat(16)}`, 23);
  addTask("chip", "done", "长引用 · External ref", "验证长引用完整可读。", 24, ref);
  addTask("last", "done", "末张普通卡 · Board preview end", "验收末卡可完整读到。", 25);
  console.log(`[folio] 预览库：${dataDir}；口令文件：${path.join(dataDir, "owner-passphrase.txt")}`);
} finally {
  await desk.close();
}
