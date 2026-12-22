import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

let desk: OpenedFolio & { root: string; passphrase: string };
let auth: { cookie: string; csrf: string };
let session: FakeSession;
let projectId: string;
let adminToken: string;

const READ_MORE_EVIDENCES = "Use mode=full or GET /api/agent/v1/tasks/{taskId}/evidences to read evidence.";
const FORBIDDEN_UNINJECTED_PROMPT = /add_evidence|FOLIO_TOKEN|FOLIO_BASE_URL|folio_run_|desk_|mcpServers|toolPolicy/;

beforeEach(async () => {
  session = new FakeSession();
  session.holdWaits = true;
  desk = await boot({ session });
  auth = await login(desk.app, desk.passphrase);
  projectId = (await (await human("POST", "/api/projects", { name: "EvidenceOptIn" })).json()).project.id;
  adminToken = (await (await human("POST", "/api/tokens", { name: "OptIn admin", scope: "admin" })).json()).secret;
});

afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
});

function human(method: string, url: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${url}`, authed(auth, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
  })));
}

function agent(method: string, url: string, body?: unknown, token = adminToken, language?: string) {
  return desk.app.request(`http://localhost/api/agent/v1${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(language ? { "x-folio-language": language } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createPlainTask(acceptanceCriteria = "1. First criterion") {
  const res = await human("POST", "/api/tasks", {
    projectId, title: "Opt-in evidence check", acceptanceCriteria, templateId: null,
  });
  expect(res.status).toBe(201);
  return (await res.json()).task.id as string;
}

async function addEvidence(taskId: string, body: Record<string, unknown>, createdAt?: string) {
  const res = await agent("POST", `/tasks/${taskId}/evidences`, body);
  expect(res.status).toBe(201);
  const { evidence } = await res.json();
  if (createdAt) {
    desk.store.db.prepare("UPDATE task_evidences SET created_at = ? WHERE id = ?").run(createdAt, evidence.id);
  }
  return evidence;
}

async function getEvidencePack(taskId: string) {
  const res = await human("GET", `/api/tasks/${taskId}`);
  expect(res.status).toBe(200);
  return (await res.json()).evidencePack;
}

async function getStageContext(taskId: string, transport: "REST" | "MCP", language: string, token = adminToken) {
  if (transport === "REST") {
    const res = await agent("GET", `/tasks/${taskId}/context?mode=stage`, undefined, token, language);
    expect(res.status).toBe(200);
    return res.json();
  }
  const res = await agent("POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "get_task_context", arguments: { taskId, mode: "stage" } },
  }, token, language);
  expect(res.status).toBe(200);
  const payload = await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  expect(payload.result?.isError).not.toBe(true);
  return JSON.parse(payload.result!.content![0]!.text);
}

describe("buildEvidencePack opt-in missingCategories truth table", () => {
  it("returns empty missingCategories when a task has zero structured evidences", async () => {
    const taskId = await createPlainTask();
    const pack = await getEvidencePack(taskId);
    expect(pack).toMatchObject({
      evidences: [],
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 0, historicalEvidences: 0 },
    });
  });

  it("keeps missingCategories empty for note-only evidence (current and historical)", async () => {
    const taskId = await createPlainTask();
    await addEvidence(taskId, { kind: "note", title: "Historical note", status: "fail" }, "2020-01-01T00:00:00.000Z");
    expect((await human("PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `/api/tasks/${taskId}/reject`, { note: "Retry" })).status).toBe(200);

    let pack = await getEvidencePack(taskId);
    expect(pack).toMatchObject({ missingCategories: [], hasFailedCheck: false, counts: { currentEvidences: 0, historicalEvidences: 1 } });

    await addEvidence(taskId, { kind: "note", title: "Current passing note", status: "info" });
    pack = await getEvidencePack(taskId);
    expect(pack).toMatchObject({ missingCategories: [], hasFailedCheck: false, counts: { currentEvidences: 1, historicalEvidences: 1 } });

    await addEvidence(taskId, { kind: "note", title: "Current failing note", status: "fail" });
    pack = await getEvidencePack(taskId);
    expect(pack).toMatchObject({ missingCategories: [], hasFailedCheck: true, counts: { currentEvidences: 2, historicalEvidences: 1 } });
  });

  it("activates missingCategories when current cycle has a partial engineering evidence", async () => {
    const taskId = await createPlainTask();
    await addEvidence(taskId, { kind: "check", title: "Unit tests", status: "pass" });
    expect(await getEvidencePack(taskId)).toMatchObject({
      missingCategories: ["diff", "review"],
      hasFailedCheck: false,
      counts: { currentEvidences: 1, historicalEvidences: 0 },
    });
  });

  it("keeps all engineering categories missing after reject when only historical engineering evidence exists", async () => {
    const taskId = await createPlainTask();
    await addEvidence(taskId, { kind: "diff", title: "Old diff", status: "fail" }, "2020-01-01T00:00:00.000Z");
    expect((await human("PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `/api/tasks/${taskId}/reject`, { note: "Rework" })).status).toBe(200);

    const pack = await getEvidencePack(taskId);
    expect(pack.currentCycleSince).toBeTruthy();
    expect(pack).toMatchObject({
      missingCategories: ["diff", "check", "review"],
      hasFailedCheck: false,
      counts: { currentEvidences: 0, historicalEvidences: 1 },
    });
  });

  it("retains engineering category expectations when history has engineering evidence and current cycle only has note", async () => {
    const taskId = await createPlainTask();
    await addEvidence(taskId, { kind: "review", title: "Prior review", status: "pass" }, "2020-01-01T00:00:00.000Z");
    expect((await human("PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await human("POST", `/api/tasks/${taskId}/reject`, { note: "Rework" })).status).toBe(200);
    await addEvidence(taskId, { kind: "note", title: "Current note", status: "fail" });

    expect(await getEvidencePack(taskId)).toMatchObject({
      missingCategories: ["diff", "check", "review"],
      hasFailedCheck: true,
      counts: { currentEvidences: 1, historicalEvidences: 1 },
    });
  });

  it("reports empty missingCategories once diff, check, and review are all present in current cycle", async () => {
    const taskId = await createPlainTask();
    await addEvidence(taskId, { kind: "diff", title: "Diff", status: "info" });
    await addEvidence(taskId, { kind: "check", title: "Check", status: "pass" });
    await addEvidence(taskId, { kind: "review", title: "Review", status: "pass" });
    expect(await getEvidencePack(taskId)).toMatchObject({
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 3, historicalEvidences: 0 },
    });

    await addEvidence(taskId, { kind: "check", title: "Regression fail", status: "fail" });
    expect(await getEvidencePack(taskId)).toMatchObject({
      missingCategories: [],
      hasFailedCheck: true,
      counts: { currentEvidences: 4, historicalEvidences: 0 },
    });
  });
});

describe("buildStageContext evidence guidance convergence", () => {
  it.each([true, false])("omits rules.evidenceGuidance and toggles readMore.evidences strictly by total > 0 (inject: %s)", async (inject) => {
    const connectionId = catalogConnectionFor(desk.store);
    expect((await human("PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: inject })).status).toBe(200);
    expect((await human("POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const { project } = await (await human("POST", "/api/projects", {
      name: `Ctx-${inject}`, defaultConnectionId: connectionId, defaultCwd: "/work/repo",
    })).json();
    const { template } = await (await human("POST", "/api/templates", {
      name: `Tpl-${inject}`, catalogConnectionId: connectionId, reuseStageAgent: true,
      stages: [{ name: "Implement", kind: "agent", position: 0, promptTemplate: "", modelCandidates: [{ provider: "omp/viate/grok-4.7" }] }],
    })).json();
    const { task } = await (await human("POST", "/api/tasks", {
      title: "Stage guidance matrix", projectId: project.id, templateId: template.id,
    })).json();
    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await human("POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);

    if (!inject) {
      const startupPrompt = session.creates.at(-1)!.options.prompt ?? "";
      expect(startupPrompt.replace(task.id, "").replace("Stage guidance matrix", "")).not.toMatch(FORBIDDEN_UNINJECTED_PROMPT);
    }

    for (const transport of ["REST", "MCP"] as const) {
      for (const language of ["zh-CN", "en"] as const) {
        const empty = await getStageContext(task.id, transport, language);
        expect(empty.rules).not.toHaveProperty("evidenceGuidance");
        expect(empty.evidenceSummary).toMatchObject({ total: 0, currentCycleTotal: 0 });
        expect(empty.readMore).not.toHaveProperty("evidences");
      }
    }

    await addEvidence(task.id, { kind: "note", title: "Observed result", status: "info" });
    for (const transport of ["REST", "MCP"] as const) {
      for (const language of ["zh-CN", "en"] as const) {
        const populated = await getStageContext(task.id, transport, language);
        expect(populated.rules).not.toHaveProperty("evidenceGuidance");
        expect(populated.evidenceSummary).toMatchObject({ total: 1, currentCycleTotal: 1 });
        expect(populated.readMore.evidences).toBe(READ_MORE_EVIDENCES);
      }
    }

    if (inject) {
      const runId = desk.store.tasks.getTask(task.id)!.current_run_id!;
      desk.store.runs.markExternalSession(runId);
      const external = await getStageContext(task.id, "MCP", "zh-CN");
      expect(external.rules.folioMcpInjected).toBe(false);
      expect(external.rules).not.toHaveProperty("evidenceGuidance");
      expect(external.evidenceSummary).toMatchObject({ total: 1, currentCycleTotal: 1 });
      expect(external.readMore.evidences).toBe(READ_MORE_EVIDENCES);
    }
  });
});
