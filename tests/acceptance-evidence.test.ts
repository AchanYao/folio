import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

let desk: OpenedFolio & { root: string };
let auth: { cookie: string; csrf: string };
let projectId: string;
let bearer: string;
let session: FakeSession;

beforeEach(async () => {
  session = new FakeSession();
  session.holdWaits = true;
  const opened = await boot({ session });
  desk = opened;
  auth = await login(desk.app, opened.passphrase);
  projectId = (await (await human("POST", "/api/projects", { name: "Evidence" })).json()).project.id;
  bearer = (await (await human("POST", "/api/tokens", { name: "Evidence runner", scope: "admin" })).json()).secret;
});

afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
});

function human(method: string, url: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${url}`, authed(auth, { method, body: body === undefined ? undefined : JSON.stringify(body) })));
}

function agent(method: string, url: string, body?: unknown, token = bearer) {
  return desk.app.request(`http://localhost/api/agent/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function task(acceptanceCriteria = "") {
  const res = await human("POST", "/api/tasks", { projectId, title: "Accept me", acceptanceCriteria, templateId: null });
  expect(res.status).toBe(201);
  return `/api/tasks/${(await res.json()).task.id}`;
}

const checklist = async (url: string) => (await human("GET", url)).json();
const putCheck = (url: string, key: string, checked: boolean, expectedRevision: number) =>
  human("PUT", `${url}/acceptance-checks/${encodeURIComponent(key)}`, { checked, expectedRevision });

async function assertOldRoundIsReadOnly(url: string, oldKey: string, oldRevision: number) {
  for (const checked of [true, false]) {
    const newRound = await checklist(url);
    const liveKey = newRound.acceptanceChecklist[0].itemKey;
    // In the new round, either nobody checked yet or another human just checked.
    if (!checked) expect((await putCheck(url, liveKey, true, newRound.acceptanceChecklistRevision)).status).toBe(200);
    const late = await putCheck(url, oldKey, checked, oldRevision);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "stale_acceptance_checklist" } });
    expect((await checklist(url)).acceptanceChecklist[0].checked).toBe(!checked);
  }
  const live = await checklist(url);
  expect((await putCheck(url, live.acceptanceChecklist[0].itemKey, false, live.acceptanceChecklistRevision)).status).toBe(200);
}

describe("acceptance evidence and checklist", () => {
  it("keeps checks separate from the source text and does not restore deleted checks if old wording returns", async () => {
    const url = await task("1. Ship it\n\n- [x] Inspect it\n* Ship it");
    const { task: original, acceptanceChecklist: items, acceptanceChecklistRevision } = await checklist(url);
    expect(items?.map((item: { text: string; checked: boolean }) => [item.text, item.checked])).toEqual([
      ["Ship it", false], ["Inspect it", false], ["Ship it", false],
    ]);
    expect(items[2].itemKey).toBe(`${items[0].itemKey}#2`);
    for (const { itemKey } of items) {
      expect((await putCheck(url, itemKey, true, acceptanceChecklistRevision)).status).toBe(200);
    }
    let detail = await (await human("GET", url)).json();
    expect(detail.task.acceptanceCriteria).toBe(original.acceptanceCriteria);
    expect(detail.acceptanceChecklist.map((item: { checked: boolean }) => item.checked)).toEqual([true, true, true]);
    expect((await human("PATCH", url, { acceptanceCriteria: "* Ship it\n2、Retest it\n- Ship it" })).status).toBe(200);
    detail = await (await human("GET", url)).json();
    expect(detail.acceptanceChecklist.map((item: { checked: boolean }) => item.checked)).toEqual([true, false, true]);
    expect((await human("PATCH", url, { acceptanceCriteria: original.acceptanceCriteria })).status).toBe(200);
    detail = await (await human("GET", url)).json();
    expect(detail.acceptanceChecklist.map((item: { checked: boolean }) => item.checked)).toEqual([true, false, true]);
  });

  it.each([0, 2])("keeps the third row's own check when the first identical row is edited (checked row %s)", async (row) => {
    const url = await task("Ship it\nUnchanged anchor\nShip it");
    const old = await checklist(url);
    expect((await putCheck(url, old.acceptanceChecklist[row].itemKey, true, old.acceptanceChecklistRevision)).status).toBe(200);
    const before = (await checklist(url)).acceptanceChecklist[row];
    const revised = "Deploy it\nUnchanged anchor\nShip it";
    expect((await human("PATCH", url, { acceptanceCriteria: revised })).status).toBe(200);
    const detail = await checklist(url);
    expect(detail.task.acceptanceCriteria).toBe(revised);
    expect(detail.acceptanceChecklist.map((item: { checked: boolean }) => item.checked)).toEqual([false, false, row === 2]);
    if (row === 2) expect(detail.acceptanceChecklist[2]).toMatchObject({ checkedAt: before.checkedAt, checkedBy: before.checkedBy });
    const stale = await putCheck(url, old.acceptanceChecklist[0].itemKey, true, old.acceptanceChecklistRevision);
    expect(stale.status).toBe(409);
  });

  it("does not assign a check to an indistinguishable duplicate after a deletion", async () => {
    const url = await task("Ship it\nShip it\nUnchanged anchor");
    const old = await checklist(url);
    expect((await putCheck(url, old.acceptanceChecklist[0].itemKey, true, old.acceptanceChecklistRevision)).status).toBe(200);
    expect((await human("PATCH", url, { acceptanceCriteria: "Ship it\nUnchanged anchor" })).status).toBe(200);
    expect((await checklist(url)).acceptanceChecklist[0].checked).toBe(false);
  });

  it("keeps opposing coverage on its original duplicate across edits without rewriting the submitted references", async () => {
    const url = await task("Ship it\nUnchanged anchor\nShip it");
    const path = `${url.replace("/api", "")}/evidences`;
    const written = await agent("POST", path, { kind: "check", title: "Opposing coverage", criteriaRefs: [
      { index: 1, status: "met", note: "First passed" }, { index: 3, status: "unmet", note: "Third failed" },
    ] });
    expect(written.status).toBe(201);
    const { evidence } = await written.json();
    const original = evidence.criteriaRefs.map(({ itemKey, index, status, note }: { itemKey: string; index: number; status: string; note: string }) => ({ itemKey, index, status, note }));
    const first = await checklist(url);
    expect(first.acceptanceChecklist.map((item: { latestEvidenceStatus: string | null }) => item.latestEvidenceStatus)).toEqual(["met", null, "unmet"]);
    expect((await putCheck(url, first.acceptanceChecklist[2].itemKey, true, first.acceptanceChecklistRevision)).status).toBe(200);
    expect((await human("PATCH", url, { acceptanceCriteria: "Deploy it\nUnchanged anchor\nShip it" })).status).toBe(200);
    const after = await checklist(url);
    expect(after.acceptanceChecklist).toMatchObject([{ latestEvidenceStatus: null, checked: false }, { latestEvidenceStatus: null, checked: false }, { latestEvidenceStatus: "unmet", checked: true }]);
    expect(after.evidencePack.evidences[0].criteriaRefs).toEqual([
      { ...original[0], currentItemKey: null }, { ...original[1], currentItemKey: after.acceptanceChecklist[2].itemKey },
    ]);
    // Reintroducing the old wording must not reattach the first ref to a newly added row.
    expect((await human("PATCH", url, { acceptanceCriteria: "Ship it\nUnchanged anchor\nShip it" })).status).toBe(200);
    const restored = await checklist(url);
    expect(restored.acceptanceChecklist).toMatchObject([{ latestEvidenceStatus: null, checked: false }, { latestEvidenceStatus: null, checked: false }, { latestEvidenceStatus: "unmet", checked: true }]);
    expect((await (await agent("GET", path)).json()).evidences[0].criteriaRefs).toEqual([
      { ...original[0], currentItemKey: null }, { ...original[1], currentItemKey: restored.acceptanceChecklist[2].itemKey },
    ]);
    expect((await human("PATCH", url, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `${url}/accept`, {})).status).toBe(200);
  });

  it("keeps audit references but does not guess live coverage when an identical row disappears", async () => {
    const url = await task("Ship it\nShip it\nUnchanged anchor");
    const path = `${url.replace("/api", "")}/evidences`;
    expect((await agent("POST", path, { kind: "check", title: "First row", criteriaRefs: [{ index: 1, status: "met", note: "Original first row" }] })).status).toBe(201);
    expect((await human("PATCH", url, { acceptanceCriteria: "Ship it\nUnchanged anchor" })).status).toBe(200);
    const detail = await checklist(url);
    expect(detail.acceptanceChecklist[0].latestEvidenceStatus).toBeNull();
    expect(detail.evidencePack.evidences[0].criteriaRefs).toEqual([
      { index: 1, itemKey: detail.acceptanceChecklist[0].itemKey, status: "met", note: "Original first row", currentItemKey: null },
    ]);
  });

  it("keeps pre-projection evidence auditable after reopening the database without guessing its live coverage", async () => {
    const url = await task("Ship it");
    const path = `${url.replace("/api", "")}/evidences`;
    const written = await agent("POST", path, { kind: "review", title: "Older record", criteriaRefs: [{ index: 1, status: "met", note: "Original review" }] });
    expect(written.status).toBe(201);
    const { evidence } = await written.json();
    // Simulate a database from before live links existed, without dropping the evidence itself.
    desk.store.db.exec("DROP TABLE task_evidence_criteria_links");
    const filename = desk.store.db.name;
    const reopened = new FolioStore(filename);
    reopened.close();
    const detail = await checklist(url);
    expect(detail.acceptanceChecklist[0].latestEvidenceStatus).toBeNull();
    expect(detail.evidencePack.evidences[0]).toMatchObject({ id: evidence.id, criteriaRefs: [{ ...evidence.criteriaRefs[0], currentItemKey: null }] });
  });

  it("stores and returns redacted evidence, preserves coverage by stable key, and keeps stage first reads small", async () => {
    const url = await task("A single sentence; intact.");
    const path = url.replace("/api", "");
    const res = await agent("POST", `${path}/evidences`, {
      kind: "check", title: "Test run", status: "fail", summary: "Bearer example_fake_test_value", command: "token=example_fake_test_value",
      commitSha: "deadbee", filesChanged: ["src/review.ts"], criteriaRefs: [{ index: 1, status: "partial", note: "password=example_fake_test_value" }],
    });
    expect(res.status).toBe(201);
    const { evidence } = await res.json();
    expect(evidence).toMatchObject({ title: "Test run", kind: "check", status: "fail", summary: "Bearer [REDACTED]", command: "token=[REDACTED]", stageRunId: null, currentCycle: true });
    expect(evidence.criteriaRefs).toEqual([{ index: 1, itemKey: expect.any(String), status: "partial", note: "password=[REDACTED]", currentItemKey: evidence.criteriaRefs[0].itemKey }]);
    expect(await (await agent("GET", `${path}/evidences`)).json()).toMatchObject({ evidences: [evidence] });
    const compact = await (await agent("GET", `${path}/context?mode=stage`)).json();
    expect(compact).toMatchObject({ evidenceSummary: { total: 1, currentCycleTotal: 1 }, readMore: { evidences: "Use mode=full or GET /api/agent/v1/tasks/{taskId}/evidences to read evidence." } });
    expect(compact.rules).not.toHaveProperty("evidenceGuidance");
    expect(JSON.stringify(compact)).not.toContain("Test run");
    for (const read of [path, `${path}/context?mode=full`]) {
      expect(await (await agent("GET", read)).json()).toMatchObject({ evidences: [evidence], acceptanceChecklist: [{ text: "A single sentence; intact.", checked: false, latestEvidenceStatus: "partial" }] });
    }
    const detail = await (await human("GET", url)).json();
    expect(detail.evidencePack).toMatchObject({ hasFailedCheck: true, missingCategories: ["diff", "review"], counts: { currentEvidences: 1 } });
    expect(detail.acceptanceChecklist[0].checked).toBe(false);
  });

  it("applies the evidence title limit after trimming surrounding whitespace", async () => {
    const url = (await task()).replace("/api", "");
    const title = "a".repeat(160);
    const accepted = await agent("POST", `${url}/evidences`, { kind: "note", title: ` ${title}\n` });
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({ evidence: { title } });
    expect((await agent("POST", `${url}/evidences`, { kind: "note", title: `${title}a` })).status).toBe(400);
  });

  it("rejects foreign references and checklist writes without human session, CSRF and same-host origin", async () => {
    const url = await task("Check this");
    const other = await task();
    const path = url.replace("/api", "");
    const { artifact } = await (await human("POST", `${other}/artifacts`, { label: "Other", href: "https://example.com" })).json();
    const { acceptanceChecklist: [item] } = await (await human("GET", url)).json();
    const check = `${url}/acceptance-checks/${item.itemKey}`;
    expect((await human("PUT", check, { checked: true })).status).toBe(400);
    const added = await agent("POST", `${path}/evidences`, { kind: "note", title: "Note", artifactIds: [artifact.id] });
    expect(added.status).toBe(400);
    expect(await (await agent("GET", `${path}/evidences`)).json()).toMatchObject({ evidences: [] });
    expect((await agent("PUT", `${path}/acceptance-checks/${item.itemKey}`, { checked: true })).status).toBe(404);
    const invalidHeaders: Record<string, string>[] = [
      { authorization: `Bearer ${bearer}`, origin: "http://localhost" }, { cookie: auth.cookie, origin: "http://localhost" },
      { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "https://elsewhere.test" }, { cookie: auth.cookie, "x-desk-csrf": auth.csrf },
    ];
    for (const headers of invalidHeaders) {
      const res = await desk.app.request(`http://localhost${check}`, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: '{"checked":true}' });
      expect([401, 403]).toContain(res.status);
    }
    expect((await human("GET", url).then((response) => response.json())).acceptanceChecklist[0].checked).toBe(false);
    const db = new FolioStore(":memory:");
    try { expect(db.db.pragma("foreign_key_list(task_acceptance_checks)")).toMatchObject([{ table: "tasks", on_delete: "CASCADE" }]); }
    finally { db.close(); }
  });

  it("binds REST and MCP writes to the run, keeps audit comments, and resets checks on stage send-back", async () => {
    const connectionId = catalogConnectionFor(desk.store);
    expect((await human("POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    expect((await human("PATCH", `/api/projects/${projectId}`, { version: 0, defaultConnectionId: connectionId, defaultCwd: "/work/app" })).status).toBe(200);
    const makeStage = (name: string, position: number) => ({ name, position, kind: "agent", allowAgentEditTask: true, autoAdvance: true,
      modelCandidates: [{ provider: "omp/viate/grok-4.7" }] });
    const templateRes = await human("POST", "/api/templates", { name: "Evidence workflow", catalogConnectionId: connectionId,
      stages: [makeStage("Build", 0), makeStage("Review", 1), { name: "Human trial", position: 2, kind: "human_only" }] });
    expect(templateRes.status, await templateRes.clone().text()).toBe(201);
    const { template } = await templateRes.json();
    const create = await human("POST", "/api/tasks", { projectId, templateId: template.id, title: "Run evidence", acceptanceCriteria: "Original\nKeep\nOriginal" });
    expect(create.status).toBe(201);
    const taskId = (await create.json()).task.id;
    const url = `/api/tasks/${taskId}`;
    const path = `/tasks/${taskId}`;
    expect((await human("POST", `${url}/start`, {})).status).toBe(200);
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const started = desk.store.tasks.getTask(taskId)!;
    const runId = started.current_run_id!;
    const foreign = (await task()).replace("/api", "");
    const { artifact } = await (await human("POST", `${url}/artifacts`, { label: "Artifact", href: "https://example.test/" })).json();
    const form = new FormData();
    form.set("file", new Blob(["Acceptance fixture"], { type: "text/plain" }), "evidence.txt");
    const uploadIn = async (target: string) => {
      const response = await desk.app.request(`http://localhost/api${target}/attachments`, authed(auth, { method: "POST", body: form }));
      expect(response.status).toBe(201);
      return (await response.json()).attachment.id as string;
    };
    const attachmentId = await uploadIn(path);
    const foreignAttachment = await uploadIn(foreign);
    const diff = { kind: "diff", title: "Changed", filesChanged: ["client/first.ts"], commitSha: "deadbee", artifactIds: [artifact.id], attachmentIds: [attachmentId],
      criteriaRefs: [{ index: 1, status: "met" }, { index: 3, status: "unmet" }] };
    const write = async (body: object, target = path, actor = token) => agent("POST", `${target}/evidences`, body, actor);
    expect((await write(diff, foreign)).status).toBe(403);
    expect((await agent("GET", `${foreign}/evidences`, undefined, token)).status).toBe(403);
    expect((await write({ ...diff, stageRunId: "run_wrong" })).status).toBe(403);
    expect((await write({ ...diff, attachmentIds: [foreignAttachment] })).status).toBe(400);
    expect((await write({ ...diff, stageRunId: "run_wrong" }, path, bearer)).status).toBe(400);
    const submitted = await write(diff);
    expect(submitted.status).toBe(201);
    expect(await submitted.json()).toMatchObject({ evidence: { stageRunId: runId, taskStageId: started.current_stage_id, runAttempt: 1, stageName: "Build", artifactIds: [artifact.id], attachmentIds: [attachmentId] } });
    const rpc = async (name: string, args: object, actor = token) => {
      const raw = await agent("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, actor);
      const body = await raw.json();
      expect(body.result?.isError ?? false, body.result?.content?.[0]?.text).toBe(false);
      return JSON.parse(body.result.content[0].text);
    };
    expect(await rpc("add_evidence", { title: "Self-review", kind: "review", status: "pass" })).toMatchObject({ evidence: { stageRunId: runId, status: "pass" } });
    expect(await rpc("add_evidence", { taskId, title: "Admin note", kind: "note", stageRunId: runId }, bearer)).toMatchObject({ evidence: { actorName: "Evidence runner", stageRunId: runId } });
    const { acceptanceChecklist: items, acceptanceChecklistRevision } = await checklist(url);
    expect((await putCheck(url, items[2].itemKey, true, acceptanceChecklistRevision)).status).toBe(200);
    await rpc("update_task", { acceptanceCriteria: "Revised\nKeep\nOriginal", reason: "Update one item" });
    expect(await (await human("GET", url)).json()).toMatchObject({
      acceptanceChecklist: [{ checked: false, text: "Revised", latestEvidenceStatus: null }, { checked: false, text: "Keep", latestEvidenceStatus: null },
        { checked: true, text: "Original", latestEvidenceStatus: "unmet" }],
      comments: [expect.objectContaining({ body: expect.stringMatching(/Original[\s\S]*Revised/) })],
    });
    await rpc("deliver_stage", { summary: "Build completed" });
    expect((await write(diff)).status).toBe(401);
    const reviewer = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    // Test the ended-but-not-yet-revoked status separately from a revoked/stale token.
    const reviewing = desk.store.tasks.getTask(taskId)!;
    const reviewingRun = desk.store.runs.getStageRun(reviewing.current_run_id!)!;
    desk.store.runs.updateStageRun(reviewingRun.id, { status: "delivered", updated_at: reviewingRun.updated_at });
    expect((await write(diff, path, reviewer)).status).toBe(409);
    desk.store.runs.updateStageRun(reviewingRun.id, { status: reviewingRun.status, updated_at: reviewingRun.updated_at });
    const beforeReject = await checklist(url);
    await rpc("reject_stage", { targetStageId: started.current_stage_id, reason: "Needs a fresh check" }, reviewer);
    expect((await write(diff, path, reviewer)).status).toBe(401);
    const rejected = await checklist(url);
    expect(rejected).toMatchObject({
      acceptanceChecklist: Array.from({ length: 3 }, () => ({ checked: false, latestEvidenceStatus: null })),
      evidencePack: { counts: { currentEvidences: 0, historicalEvidences: 3 } },
    });
    expect(rejected.evidencePack.evidences.find((entry: { kind: string }) => entry.kind === "diff")).toMatchObject({ currentCycle: false,
      criteriaRefs: [{ index: 1, status: "met", currentItemKey: null }, { index: 3, status: "unmet", currentItemKey: null }],
    });
    await assertOldRoundIsReadOnly(url, beforeReject.acceptanceChecklist[0].itemKey, beforeReject.acceptanceChecklistRevision);
  });

  it("resets checks and archives earlier evidence on plain return, but never gates acceptance on the pack", async () => {
    const url = await task("Check it");
    const path = url.replace("/api", "");
    const { acceptanceChecklist: [item], acceptanceChecklistRevision } = await checklist(url);
    expect((await putCheck(url, item.itemKey, true, acceptanceChecklistRevision)).status).toBe(200);
    expect((await agent("POST", `${path}/evidences`, { kind: "check", title: "Before return", status: "fail" })).status).toBe(201);
    const id = url.split("/").at(-1)!;
    // Give the historical fixture an earlier timestamp even on a fast clock.
    desk.store.db.prepare("UPDATE task_evidences SET created_at = ? WHERE task_id = ?").run("2020-01-01T00:00:00.000Z", id);
    expect((await human("PATCH", url, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `${url}/reject`, { note: "Try again" })).status).toBe(200);
    expect(await (await human("GET", url)).json()).toMatchObject({ acceptanceChecklist: [{ checked: false }], evidencePack: { hasFailedCheck: false, evidences: [{ currentCycle: false }] } });
    await assertOldRoundIsReadOnly(url, item.itemKey, acceptanceChecklistRevision);
    expect((await human("PATCH", url, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `${url}/accept`, {})).status).toBe(200);
    const closed = await task("Leave untouched");
    const { acceptanceChecklist: [readOnly] } = await (await human("GET", closed)).json();
    expect((await human("POST", `${closed}/close`, { reason: "Finished preview" })).status).toBe(200);
    expect((await human("PUT", `${closed}/acceptance-checks/${readOnly.itemKey}`, { checked: true })).status).toBe(409);
    expect((await agent("POST", `${closed.replace("/api", "")}/evidences`, { kind: "note", title: "Closed" })).status).toBe(409);
    expect((await (await human("GET", await task())).json()).acceptanceChecklist).toEqual([]);
  });
});
