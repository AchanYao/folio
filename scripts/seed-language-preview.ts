import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { newId } from "../server/crypto.js";
import { openDesk } from "../server/open.js";
import { authed, FakeSession } from "../tests/helpers.js";
import { seedTaskDetail, type TaskDetailFixtures } from "../tests/task-detail-fixtures.js";

function fail(message: string): never {
  console.error(`[folio] ${message}`);
  process.exit(1);
}

const requested = process.env.DESK_DATA_DIR?.trim();
if (!requested) fail("请显式设置 DESK_DATA_DIR（隔离的预览数据目录）。");
if (process.env.DESK_DEMO === "1") fail("预览库使用日常模式，不要设置 DESK_DEMO=1。");
const dataDir = path.resolve(requested);
const repository = path.resolve(import.meta.dirname, "..");
const relative = path.relative(repository, dataDir);
const outsideRepository = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
if (!outsideRepository) {
  fail(`预览数据目录必须在仓库之外：${dataDir}`);
}
if (existsSync(dataDir)) {
  if (!statSync(dataDir).isDirectory()) fail(`预览数据目录不是目录：${dataDir}`);
  if (readdirSync(dataDir).length > 0) fail(`预览数据目录必须是空的：${dataDir}`);
}

const session = new FakeSession();
session.holdWaits = true;
const desk = openDesk(
  { DESK_DATA_DIR: dataDir, DESK_DEMO: "0", DESK_PORT: "0" },
  { opener: () => session, waitTimeoutMs: 30 },
);

try {
  const webSession = {
    id: newId("ses"),
    csrf: newId("csrf"),
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };
  desk.store.insertSession(webSession);
  const auth = { cookie: `folio_session=${webSession.id}`, csrf: webSession.csrf };
  const tasks: TaskDetailFixtures = await seedTaskDetail(desk, auth);
  const attachment = new FormData();
  attachment.set("file", new Blob(["原文 Preview ファイル"], { type: "text/plain" }), "原文 Preview ファイル.txt");
  const upload = await desk.app.request(`http://localhost/api/tasks/${tasks.mixed.id}/attachments`, authed(auth, { method: "POST", body: attachment }));
  if (!upload.ok) throw new Error(`Preview attachment: ${upload.status} ${await upload.text()}`);
  if (process.env.FOLIO_PREVIEW_CLOSE === "1") {
    const source = `/api/tasks/${tasks.unreachable.id}`;
    const fixtureFile = new FormData();
    fixtureFile.set("file", new Blob(["Closure preview history"], { type: "text/plain" }), "closure-history.txt");
    for (const [suffix, body] of [
      ["comments", JSON.stringify({ body: "立项记录 · Original scoping note" })],
      ["artifacts", JSON.stringify({ label: "需求记录 · Original brief", href: "https://example.com/brief" })],
      ["attachments", fixtureFile],
      ["links", JSON.stringify({ targetTaskId: tasks.waitingDependencies.id, relation: "blocks" })],
    ] as const) {
      const response = await desk.app.request(`http://localhost${source}/${suffix}`, authed(auth, { method: "POST", body }));
      if (!response.ok) throw new Error(`Closure preview ${suffix}: ${response.status} ${await response.text()}`);
    }
  }
  const passphraseFile = path.join(dataDir, "owner-passphrase.txt");
  console.log(`[folio] 已写入预览数据目录：${dataDir}`);
  console.log(`[folio] 任务夹具：${Object.entries(tasks).map(([name, task]) => `${name}=${task.title}`).join("，")}`);
  console.log("[folio] 所有连接已关闭 Paseo 监视，预览不依赖真实 Paseo。");
  console.log(`[folio] 本机口令文件：${passphraseFile}`);
  console.log(`[folio] 取口令：cat ${JSON.stringify(passphraseFile)}`);
  console.log(`[folio] 启动预览：npm run build && DESK_DATA_DIR=${JSON.stringify(dataDir)} DESK_PORT=47321 npm start`);
  console.log("[folio] 入口：http://127.0.0.1:47321");
} finally {
  await desk.close();
}