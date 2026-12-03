import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { newId } from "../server/crypto.js";
import { openDesk } from "../server/open.js";
import { authed, bindRunToken, FakeSession } from "../tests/helpers.js";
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
  if (process.env.FOLIO_PREVIEW_EVIDENCE === "1") {
    const human = async (id: string, method: string, pathSuffix: string, body: unknown) => {
      const response = await desk.app.request(`http://localhost/api/tasks/${id}${pathSuffix}`, authed(auth, { method, body: JSON.stringify(body) }));
      if (!response.ok) throw new Error(`Preview fixture ${method} ${pathSuffix}: ${response.status} ${await response.text()}`);
      return await response.json();
    };
    const criterion = "原文そのまま · Verify the production build";
    const acceptanceCriteria = `- ${criterion}\n2. Inspect the attached report`;
    const projectId = desk.store.getTask(tasks.plain.id)!.project_id;
    const plainFixture = async (title: string, criteria: string) => {
      const response = await desk.app.request("http://localhost/api/tasks", authed(auth, { method: "POST", body: JSON.stringify({
        projectId, templateId: null, title, status: "awaiting_review", acceptanceCriteria: criteria,
      }) }));
      if (!response.ok) throw new Error(`Preview ${title}: ${response.status}`);
      const { task } = await response.json();
      return { id: task.id as string, title };
    };
    const plainRace = await plainFixture("Two-tab plain return", acceptanceCriteria);
    const duplicates = await plainFixture("Opposing coverage on identical criteria", "Ship it\nUnchanged anchor\nShip it");
    for (const { id } of [tasks.agent, tasks.plain, tasks.mixed, tasks.plainBacklog, tasks.historical, tasks.human, tasks.middle]) {
      await human(id, "PATCH", "", { acceptanceCriteria });
    }
    // The preview setup uses its own database and mock host; only the browser uses the production server.
    const token = bindRunToken(desk.store, tasks.human.runId, "Preview reviewer");
    const { secret: admin } = await (await desk.app.request("http://localhost/api/tokens", authed(auth, { method: "POST", body: '{"name":"Preview evidence"}' }))).json();
    const evidence = async (id: string, body: object, bearer: string = admin) => {
      const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${id}/evidences`, {
        method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`Preview evidence: ${response.status} ${await response.text()}`);
    };
    const full = tasks.agent;
    const { artifact } = await human(full.id, "POST", "/artifacts", { label: "Preview artifact", href: "https://example.com/report" });
    const report = new FormData();
    report.set("file", new Blob(["Preview acceptance report\n"], { type: "text/plain" }), "preview-report.txt");
    const uploaded = await desk.app.request(`http://localhost/api/tasks/${full.id}/attachments`, authed(auth, { method: "POST", body: report }));
    if (!uploaded.ok) throw new Error(`Preview report: ${uploaded.status}`);
    const { attachment: reportFile } = await uploaded.json();
    await evidence(full.id, { kind: "diff", stageRunId: full.runId, title: "Change summary", commitSha: "a".repeat(80),
      filesChanged: [`src/${"LongDirectoryName".repeat(16)}/detail.tsx`], artifactIds: [artifact.id] });
    await evidence(full.id, { kind: "check", stageRunId: full.runId, status: "pass", title: "Production build passed", command: "npm run build",
      criteriaRefs: [{ index: 1, status: "met" }], attachmentIds: [reportFile.id] });
    await evidence(full.id, { kind: "check", stageRunId: full.runId, status: "fail", title: "Follow-up check failed",
      command: `npm run verify --target=${"v".repeat(268)}`, summary: "One check still needs review. This does not block the human decision." });
    await evidence(full.id, { kind: "review", stageRunId: full.runId, status: "warn", title: "Independent review", summary: "The remaining issue is in the preview fixture." });
    await evidence(tasks.historical.id, { kind: "note", title: "Partial evidence only" });
    await evidence(duplicates.id, { kind: "check", title: "Duplicate coverage", status: "fail", criteriaRefs: [
      { index: 1, status: "met", note: "First passed" }, { index: 3, status: "unmet", note: "Third failed" },
    ] });
    await evidence(tasks.mixed.id, { kind: "check", title: "Historical passing result", status: "pass" });
    desk.store.db.prepare("UPDATE task_evidences SET created_at = ? WHERE task_id = ?").run("2020-01-01T10:00:00.000Z", tasks.mixed.id);
    await evidence(tasks.mixed.id, { kind: "note", title: "Current round note" });
    await evidence(tasks.human.id, { kind: "note", title: "Human stage can still be approved with this reminder" }, token);
    await human(tasks.plainBacklog.id, "POST", "/close", { reason: "Closed fixture" });
    writeFileSync(path.join(dataDir, "acceptance-preview.json"), JSON.stringify({
      full, empty: tasks.plain, history: tasks.mixed, closed: tasks.plainBacklog, partial: tasks.historical, human: tasks.human,
      plainRace, stagedRace: tasks.middle, duplicates,
    }, null, 2));
  }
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