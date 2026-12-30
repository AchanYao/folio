import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentDto } from "@shared/dto/collaboration.js";
import type { AssociationDto, DispatchDto } from "@shared/dto/connection.js";
import type { ReviewBriefDetailDto } from "@shared/dto/review-brief.js";
import type { OpenedFolio } from "../server/open.js";
import { readRedactor, type ReadSecretStore } from "../server/read-redact.js";
import { executionRedactionValues, redactSensitiveText } from "../server/redact.js";
import { taskBodyHash } from "../server/store/stage-runs.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, sampleAgent } from "./helpers.js";

const FIXTURE_SECRET = "fake connection credential 7309";
const STAGE_NAME = "Review";
const opened: Array<Pick<OpenedFolio, "close"> & { root: string }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    try { await desk.close(); } finally { await cleanup(desk.root); }
  }
});

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return await response.json() as T;
}

async function error(response: Response, status: number, code: string) {
  expect(await json(response, status)).toMatchObject({ error: { code } });
}

async function fixture() {
  const desk = await boot();
  opened.push(desk);
  desk.session.holdWaits = true;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.secrets.set(connectionId, FIXTURE_SECRET);
  await desk.bridge.watch(connectionId);
  const human = async (method: string, path: string, data?: unknown, headers?: Record<string, string>) => desk.app.request(`http://localhost/api${path}`, authed(auth, {
    method, ...(headers ? { headers } : {}), body: data === undefined ? undefined : JSON.stringify(data),
  }));
  const agent = async (token: string, method: string, path: string, data?: unknown) => desk.app.request(`http://localhost/api/agent/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const mcp = async (token: string, name: string, args: object) => {
    const { result } = await json<{ result: { isError?: boolean; content: [{ text: string }] } }>(
      await agent(token, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    );
    expect(result.isError ?? false).toBe(false);
    return JSON.parse(result.content[0].text) as unknown;
  };
  const { project } = await json<{ project: { id: string } }>(await human("POST", "/projects", {
    name: "History baseline", defaultConnectionId: connectionId, defaultCwd: "/repo",
  }), 201);
  const { secret: admin } = await json<{ secret: string }>(await human("POST", "/tokens", { name: "History reader" }), 201);

  async function makeTask({ stage, start = false, ...fields }: {
    title: string; stage?: Record<string, unknown>; start?: boolean;
    description?: string; acceptanceCriteria?: string;
  }) {
    const templateId = stage ? (await json<{ template: { id: string } }>(await human("POST", "/templates", {
      name: `${fields.title} workflow`, catalogConnectionId: connectionId,
      stages: [{ name: STAGE_NAME, kind: "agent", provider: "codex/gpt", autoAdvance: true, ...stage }],
    }), 201)).template.id : null;
    const { task } = await json<{ task: { id: string } }>(await human("POST", "/tasks", {
      projectId: project.id, templateId, ...fields,
    }), 201);
    const path = `/tasks/${task.id}`;
    if (templateId) bindTaskSnapshot(desk.store, task.id, templateId);
    if (start) await json(await human("POST", `${path}/start`, {}));
    const stageId = desk.store.workflow.listTaskStages(task.id)[0]?.id;
    const runId = desk.store.tasks.getTask(task.id)!.current_run_id;
    const runToken = start ? desk.session.creates.at(-1)!.options.env!.FOLIO_TOKEN! : undefined;
    return { id: task.id, path, stageId, runId, runToken };
  }

  return { desk, human, agent, mcp, admin, connectionId, makeTask };
}

it("preserves URL credential masking across long scheme and authority candidates", () => {
  const longRun = "a".repeat(100_000);
  expect(redactSensitiveText(longRun)).toBe(longRun);
  const plainUrl = `${longRun}://example.test:${longRun}/path`;
  expect(redactSensitiveText(plainUrl)).toBe(plainUrl);
  const credentialUrl = `0+${longRun}://${longRun}:${longRun}:suffix@example.test/path`;
  expect(redactSensitiveText(credentialUrl)).toBe(`0+${longRun}://[REDACTED]@example.test/path`);
  expect(redactSensitiveText("0+://user:pass@host A+.-://user:pass@host b://user:@host c://user:pa/ss@host"))
    .toBe("0+://user:pass@host A+.-://[REDACTED]@host b://user:@host c://user:pa/ss@host");
});

it("rejects a missing dictionary source instead of presenting unmasked history", () => {
  expect(() => readRedactor({} as ReadSecretStore)).toThrow(TypeError);
});

it("protects original credential carriers even when an execution header masks their syntax", () => {
  const value = ["synthetic", "credential", "041"].join("-");
  const secrets = executionRedactionValues([], ["="], new Set(["="]));
  const text = `started password=${value} and continued`;
  expect(redactSensitiveText(text, secrets)).not.toContain(value);
  expect(redactSensitiveText(text, secrets, "model_handoff")).not.toContain(value);
  const json = JSON.stringify({ diagnostic: `observed password='${value}'`, Authorization: `Basic ${value}=`, untouched: "ok" });
  const masked = redactSensitiveText(json, secrets, "model_handoff");
  expect(masked).not.toContain(value);
  expect(JSON.parse(masked)).toMatchObject({ untouched: "ok" });
});

it("shares one dictionary snapshot across each history response and evidence write receipt", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Snapshot fixture" });
  const input = { kind: "note", title: `Checked ${FIXTURE_SECRET}` };
  await json(await f.human("POST", `${task.path}/comments`, { body: FIXTURE_SECRET }), 201);
  let reads = 0;
  f.desk.store.setKnownSecrets(() => ++reads === 1 ? [FIXTURE_SECRET] : []);
  for (const add of [
    () => f.agent(f.admin, "POST", `${task.path}/evidences`, input).then((response) => json(response, 201)),
    () => f.mcp(f.admin, "add_evidence", { taskId: task.id, ...input }),
  ]) {
    reads = 0;
    expect(await add()).toMatchObject({ evidence: { title: "Checked [REDACTED]" } });
    expect(reads).toBe(1);
  }
  for (const get of [
    () => f.human("GET", task.path).then((response) => json(response)),
    () => f.agent(f.admin, "GET", task.path).then((response) => json(response)),
    () => f.agent(f.admin, "GET", `${task.path}/context?mode=full`).then((response) => json(response)),
    () => f.mcp(f.admin, "get_task_context", { taskId: task.id }),
  ]) {
    reads = 0;
    expect(await get()).toMatchObject({ comments: [{ body: "[REDACTED]", summary: "[REDACTED]" }] });
    expect(reads).toBe(1);
  }
});

it("uses the local read dictionary in attach and create-with-session receipts", async () => {
  const f = await fixture();
  const credential = "synthetic rotated credential 8421";
  f.desk.store.setKnownSecrets(() => [credential]);
  f.desk.session.failUpdateAgentLabels = new Error(`Label sync refused ${credential}`);
  const tasks = await Promise.all(["human", "agent", "mcp"].map((surface) => f.makeTask({ title: `Attach ${surface}`, stage: {} })));
  const seed = f.desk.store.tasks.getTask(tasks[0]!.id)!;

  function session(agentId: string) {
    f.desk.session.agents = [sampleAgent({ id: agentId, title: `External ${credential}`, cwd: "/repo", workspaceId: null })];
    return { agentId, connectionId: f.connectionId };
  }

  for (const [index, request] of [
    (body: object) => f.human("POST", `${tasks[0]!.path}/attach-session`, body).then((response) => json(response, 201)),
    (body: object) => f.agent(f.admin, "POST", `${tasks[1]!.path}/attach-session`, body).then((response) => json(response, 201)),
    (body: object) => f.mcp(f.admin, "attach_session", { taskId: tasks[2]!.id, ...body }),
  ].entries()) {
    const agentId = `ext-attach-${index}`;
    expect(await request(session(agentId))).toMatchObject({
      task: { id: tasks[index]!.id },
      run: { paseoAgentId: agentId, paseoAgentTitle: "External [REDACTED]", externalSession: true },
      labelSync: { synced: false, error: "Label sync refused [REDACTED]" },
    });
    expect(f.desk.store.runs.listStageRuns(tasks[index]!.id)[0]?.paseo_agent_title).toBe(`External ${credential}`);
  }

  for (const surface of ["agent", "mcp"]) {
    const title = `Create ${surface}`;
    const agentId = `ext-create-${surface}`;
    const body = { title, projectId: seed.project_id, templateId: seed.template_id, attachSession: session(agentId) };
    const result = surface === "agent" ? await json(await f.agent(f.admin, "POST", "/tasks", body), 201) : await f.mcp(f.admin, "create_task", body);
    expect(result).toMatchObject({
      task: { title }, started: true,
      run: { paseoAgentId: agentId, paseoAgentTitle: "External [REDACTED]" },
      labelSync: { synced: false, error: "Label sync refused [REDACTED]" },
    });
  }
});

it("takes the create failure response dictionary after the awaited start", async () => {
  const f = await fixture();
  const seed = await f.makeTask({ title: "Start fixture", stage: {} });
  const { project_id: projectId, template_id: templateId } = f.desk.store.tasks.getTask(seed.id)!;
  const start = vi.spyOn(f.desk.engine, "startWorkflow");
  try {
    for (const surface of ["agent", "mcp"]) {
      const credential = `rotated ${surface} credential 9528`;
      f.desk.store.setKnownSecrets(() => []);
      start.mockImplementationOnce(async () => {
        f.desk.store.setKnownSecrets(() => [credential]);
        throw new Error(`Start declined ${credential}`);
      });
      const body = { title: `Start via ${surface}`, projectId, templateId, autoStart: true };
      const result = surface === "agent" ? await json(await f.agent(f.admin, "POST", "/tasks", body), 201) : await f.mcp(f.admin, "create_task", body);
      expect(result).toMatchObject({ task: { title: body.title }, started: false, startError: "Start declined [REDACTED]" });
    }
  } finally {
    start.mockRestore();
  }
});

it("masks the full legacy comment before making a 200-unit Agent history preview", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Legacy preview" });
  const prefix = "x".repeat(188) + " ";
  const body = prefix + FIXTURE_SECRET;
  const write = await json<{ comment: CommentDto }>(await f.human("POST", `${task.path}/comments`, { body }), 201);
  const expected = prefix + "[REDACTED]";
  const context = await json(await f.agent(f.admin, "GET", `${task.path}/context`));
  expect(context).toMatchObject({ comments: [{ id: write.comment.id, body: expected, summary: expected, truncated: false, bodyLength: expected.length }] });
  expect(f.desk.store.collaboration.getComment(write.comment.id)?.body).toBe(body);
});

it("keeps Human history masking read-only while preserving the editable task, stage and artifact values", async () => {
  const f = await fixture();
  const description = `Exact form input: ${FIXTURE_SECRET}`;
  const promptTemplate = `Exact prompt: ${FIXTURE_SECRET}`;
  const task = await f.makeTask({ title: "Human detail", description, stage: { promptTemplate }, start: true });
  const href = "https://example.test/artifacts?label=ready%20to%20review#result";
  const rawActivity = `Host said ${FIXTURE_SECRET}; retry remains available.`;
  const rawError = `Setup failed: ${FIXTURE_SECRET}`;
  const rawMessage = `Last diagnostic: ${FIXTURE_SECRET}`;
  const at = "2026-01-02T00:00:00.000Z";
  // Simulate pre-existing raw history, not a write endpoint that already masks these inputs.
  f.desk.store.collaboration.insertActivity({
    id: "act_history", task_id: task.id, actor_type: "agent", actor_name: "Review bot",
    kind: "run_failed", body: rawActivity, created_at: at,
  });
  f.desk.store.collaboration.insertArtifact({
    id: "art_history", task_id: task.id, label: "Review artifact", href, created_by: "Owner", created_at: at,
  });
  f.desk.store.runs.updateStageRun(task.runId!, { error: rawError, last_message: rawMessage, updated_at: at });

  const res = await f.human("GET", task.path);
  expect(await json(res)).toMatchObject({
    task: { id: task.id, description },
    stages: [{ id: task.stageId, name: STAGE_NAME, promptTemplate }],
    artifacts: [{ id: "art_history", label: "Review artifact", href }],
    activity: expect.arrayContaining([expect.objectContaining({ id: "act_history", actorName: "Review bot", body: "Host said [REDACTED]; retry remains available." })]),
    runs: [{ id: task.runId, taskStageId: task.stageId, status: "running", error: "Setup failed: [REDACTED]", lastMessage: "Last diagnostic: [REDACTED]" }],
  });
  expect(f.desk.store.collaboration.listActivity(task.id).find(({ id }) => id === "act_history")?.body).toBe(rawActivity);
  expect(f.desk.store.runs.getStageRun(task.runId!)).toMatchObject({ error: rawError, last_message: rawMessage });
});

it("returns ordered association and dispatch receipts on both details without exposing the stored dispatch prompt", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Legacy dispatch" });
  type Sessions = { associations: AssociationDto[]; dispatches: DispatchDto[] };
  const expected: Sessions = { associations: [], dispatches: [] };
  for (const n of [1, 2]) {
    const agentId = `agt_fixture_${n}`;
    const agentTitle = `Review agent ${n}`;
    const createdAt = `2026-01-0${n}T00:00:00.000Z`;
    const association = { id: `asc_fixture_${n}`, taskId: task.id, connectionId: f.connectionId, agentId, agentTitle, createdAt };
    const dispatch: DispatchDto = { ...association, id: `dsp_fixture_${n}`, state: "turn_finished", idempotencyKey: `key_fixture_${n}`,
      paseoStatus: "idle", lastMessage: `Review ${n} complete`, error: null, allowInterrupt: false, updatedAt: createdAt };
    f.desk.store.tasks.insertAssociation({
      id: association.id, task_id: task.id, connection_id: f.connectionId, agent_id: agentId, agent_title: agentTitle, created_at: createdAt,
    });
    f.desk.store.tasks.insertDispatch({
      id: dispatch.id, task_id: task.id, connection_id: f.connectionId, agent_id: agentId, agent_title: agentTitle,
      idempotency_key: dispatch.idempotencyKey, message_id: `msg_fixture_${n}`, prompt: "Private dispatch instructions",
      state: "turn_finished", paseo_status: "idle", last_message: dispatch.lastMessage, error: null, allow_interrupt: 0,
      created_at: createdAt, updated_at: createdAt,
    });
    expected.associations.unshift(association);
    expected.dispatches.unshift(dispatch);
  }
  for (const res of await Promise.all([f.human("GET", task.path), f.agent(f.admin, "GET", task.path)])) {
    const { associations, dispatches } = await json<Sessions>(res);
    expect({ associations, dispatches }).toEqual(expected);
  }
});

it("preserves non-sensitive UTF-16 mentions through replay, patch and full reads; previews omit stale offsets", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Unstarted review", stage: {} });
  const path = `${task.path}/comments`;
  const empty = { comments: [], total: 0, hasMore: false, nextBeforeId: null };
  for (const res of await Promise.all([f.human("GET", task.path), f.agent(f.admin, "GET", task.path)])) {
    expect(await json(res)).toMatchObject({ associations: [], dispatches: [], links: [], parents: [], childProgress: null });
  }
  expect(await json(await f.agent(f.admin, "GET", path))).toEqual(empty);
  expect(await f.mcp(f.admin, "get_task_comments", { taskId: task.id })).toEqual(empty);
  expect(await json(await f.agent(f.admin, "GET", `${task.path}/runs`))).toEqual({ runs: [], total: 0, hasMore: false, nextBeforeId: null });

  const post = async (data: object, status = 201) => (await json<{ comment: CommentDto }>(await f.human("POST", path, data), status)).comment;
  const first = await post({ body: "Start of thread" });
  const prefix = `${"验".repeat(199)}😀 `;
  const label = "@#1 Review";
  const body = `${prefix}${label}`;
  const mentions = [{ stageId: task.stageId!, label, start: prefix.length, end: body.length }];
  const input = { body, kind: "question", notifyStageIds: [task.stageId], mentions, submissionId: "baseline-mention" };
  await error(await f.human("POST", path, { ...input, mentions: [{ ...mentions[0], start: 199 }] }), 400, "invalid_comment_mentions");
  const question = await post(input);
  expect(question).toMatchObject({ body, mentions, status: "open", notifications: [{ stageId: task.stageId, stageName: STAGE_NAME, status: "skipped", reason: "no_agent" }] });
  expect(await post(input, 200)).toEqual(question);
  const last = await post({ body: "End of thread" });

  const patched = (await json<{ comment: CommentDto }>(await f.human("PATCH", `${path}/${question.id}`, { status: "addressed" }))).comment;
  expect(patched).toMatchObject({ id: question.id, status: "addressed", body, mentions, notifications: question.notifications });
  const getPage = (query: string) => f.agent(f.admin, "GET", `${path}${query}`);
  const page = await json<{ comments: CommentDto[] }>(await getPage("?limit=2"));
  expect(page).toMatchObject({ total: 3, hasMore: true, nextBeforeId: question.id, comments: [
    { id: question.id, body: `${"验".repeat(199)}…`, truncated: true, bodyLength: body.length },
    { id: last.id, body: "End of thread", truncated: false },
  ] });
  expect(page.comments[0]).not.toHaveProperty("mentions");
  expect(await f.mcp(f.admin, "get_task_comments", { taskId: task.id, limit: 2 })).toEqual(page);
  expect(await json(await getPage(`?beforeId=${question.id}`))).toMatchObject({ comments: [{ id: first.id }], total: 3, hasMore: false, nextBeforeId: null });
  expect(await json(await getPage(`?beforeId=${first.id}`))).toEqual({ ...empty, total: 3 });
  await error(await getPage("?beforeId=absent-comment"), 404, "not_found");
  await error(await getPage("?onlyOpen=unexpected"), 400, "bad_field");
  const full = await json<{ comment: CommentDto }>(await getPage(`/${question.id}`));
  expect(full).toMatchObject({ comment: { ...patched, truncated: false, bodyLength: body.length } });
  expect(await f.mcp(f.admin, "get_task_comments", { taskId: task.id, commentId: question.id })).toEqual(full);
  expect(await json(await getPage("?kind=question&full=1"))).toEqual({ comments: [full.comment], total: 1, hasMore: false, nextBeforeId: null });
  expect(await json(await f.human("GET", task.path))).toMatchObject({ comments: [{ id: first.id }, patched, { id: last.id }] });
});

it("retains sensitive-stage write masking and run scope on REST and MCP without changing evidence identity", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Setup review", stage: { allowAgentSubmitSetupProposal: true }, start: true, acceptanceCriteria: "- Review the result" });
  const other = await f.makeTask({ title: "Other task" });
  const token = task.runToken!;
  const path = `${task.path}/comments`;
  const input = { body: `Captured ${FIXTURE_SECRET}.`, summary: `Review ${FIXTURE_SECRET}`, kind: "question" };
  const expected = { body: "Captured [REDACTED].", summary: "Review [REDACTED]", stageRunId: task.runId, status: "open" };
  const rest = await json<{ comment: CommentDto }>(await f.agent(token, "POST", path, { ...input, idempotencyKey: "rest-baseline" }), 201);
  expect(rest.comment).toMatchObject(expected);
  expect(await json(await f.agent(token, "POST", path, { ...input, idempotencyKey: "rest-baseline" }))).toEqual(rest);
  expect(await f.mcp(token, "add_comment", { ...input, idempotencyKey: "mcp-baseline" })).toMatchObject({ comment: expected });
  expect(f.desk.store.collaboration.listComments(task.id).map(({ body, summary, stage_run_id }) => ({ body, summary, stage_run_id }))).toEqual(
    Array.from({ length: 2 }, () => ({ body: expected.body, summary: expected.summary, stage_run_id: task.runId })),
  );
  await error(await f.agent(token, "GET", `${other.path}/comments`), 403, "forbidden");
  await error(await f.agent(token, "POST", `${other.path}/comments`, input), 403, "forbidden");

  const commitSha = "a8d698dad9d25fbe37c7675640ce0affb7c20ec5";
  const evidencePath = `${task.path}/evidences`;
  const evidencePayload = { kind: "check", title: "Local check", summary: `Masked ${FIXTURE_SECRET}`, commitSha, criteriaRefs: [{ index: 1, status: "met" }] };
  const { evidence } = await json<{ evidence: { id: string; criteriaRefs: [{ itemKey: string }] } }>(await f.agent(token, "POST", evidencePath, evidencePayload), 201);
  const { itemKey } = evidence.criteriaRefs[0];
  expect(evidence).toMatchObject({ stageRunId: task.runId, summary: "Masked [REDACTED]", commitSha, criteriaRefs: [{ itemKey: expect.any(String), currentItemKey: itemKey, status: "met" }] });
  expect(await json(await f.agent(token, "GET", evidencePath))).toEqual({ evidences: [evidence] });
  await error(await f.agent(token, "GET", `${other.path}/evidences`), 403, "forbidden");
  expect(await json(await f.human("PUT", `${task.path}/acceptance-checks/${encodeURIComponent(itemKey)}`, { checked: true, expectedRevision: 0 }))).toMatchObject({
    acceptanceChecklist: [{ itemKey, text: "Review the result", checked: true, latestEvidenceStatus: "met" }],
  });
});

const decisionReplayCases = [
  { label: "historical mask overlap", secrets: ["ACTED"], note: "ACTED", oldNote: "[RED[REDACTED]]", changed: "[REDACTED]", status: 200 },
  { label: "historical sorted multi-secret overlap", secrets: ["REDACTED", "RED"], note: "REDACTED", oldNote: "[[[[REDACTED]ACTED]ACTED]]", status: 200 },
  { label: "historical ordinary secret", secrets: ["secret-123"], note: "secret-123", oldNote: "[REDACTED]", status: 200 },
  { label: "historical batch shrinking below the limit", secrets: ["[REDACTED]Z"], note: "", oldNote: "", longBatch: true, status: 200 },
  { label: "intermediate single-pass overlap from a secret", secrets: ["ACTED"], note: "ACTED", oldNote: "[REDACTED]", status: 409 },
  { label: "intermediate single-pass overlap from a mask", secrets: ["ACTED"], note: "[REDACTED]", oldNote: "[RED[REDACTED]]", status: 409 },
  { label: "new decision with a mask", secrets: ["ACTED"], note: "[REDACTED]", storedNote: "[RED[REDACTED]]", changed: "ACTED", status: 200 },
  { label: "new decision with a secret", secrets: ["ACTED"], note: "ACTED", storedNote: "[REDACTED]", changed: "[REDACTED]", status: 200 },
  { label: "new decision with only the historical form over budget", secrets: ["D"], note: "D".repeat(2000), storedNote: "[REDACTED]".repeat(2000), status: 200 },
] as const;

describe.each(["human", "agent"] as const)("%s sensitive decision hash cutover", (surface) => {
  it.each(decisionReplayCases)("replays $label only under the supported normalization", async (testCase) => {
    const f = await fixture();
    const task = await f.makeTask({ title: "Hash cutover", stage: { allowAgentSubmitSetupProposal: true }, start: true });
    const path = `${task.path}/briefs`;
    const { brief } = await json<{ brief: ReviewBriefDetailDto }>(await f.agent(task.runToken!, "POST", path, {
      title: "Readout", bottomLine: "Collect more evidence", approvalEffect: "continue_stage",
      sections: [{ id: "checks", heading: "Checks", body: "Evidence" }],
    }), 201);
    const decide = (body: object, who: "human" | "agent" = surface) => who === "human"
      ? f.human("POST", `${path}/${brief.id}/decide`, body)
      : f.agent(f.admin, "POST", `${path}/${brief.id}/decide`, body);
    const batch = (body: string) => Array.from({ length: 10 }, () => ({ anchorType: "section", sectionId: "checks", body }));
    const longBatch = "longBatch" in testCase;
    const annotations = longBatch ? batch("[REDACTED]ZZ".repeat(300)) : [];
    const request = {
      action: "ask", expectedStageId: task.stageId, expectedRunId: task.runId, expectedRev: 1, expectedStatus: "pending_review",
      note: testCase.note, annotations, idempotencyKey: "replay", notifyCurrentRun: false,
    };
    type Receipt = { brief: ReviewBriefDetailDto; commentId: string; createdAnnotations: ReviewBriefDetailDto["annotations"] };
    let receipt: Receipt;
    if ("oldNote" in testCase) {
      const historical = longBatch ? batch("[REDACTED]".repeat(300)) : [];
      f.desk.store.setKnownSecrets(() => []);
      receipt = await json(await decide({ ...request, note: testCase.oldNote, annotations: historical, idempotencyKey: "seed" }));
      const seed = f.desk.store.reviewBriefs.getOp(brief.id, "seed")!;
      // Seed old normalized values without invoking the current redaction implementation.
      const { action, expectedStageId, expectedRunId, expectedRev, expectedStatus, notifyCurrentRun } = request;
      const canonical = {
        action, expectedStageId, expectedRunId, expectedRev, expectedStatus, choices: [],
        annotations: historical.map(({ anchorType, sectionId, body }) => ({ anchorType, sectionId, sectionHeading: "Checks", quote: "", body })),
        note: testCase.oldNote, targetStageId: null, notifyCurrentRun,
      };
      f.desk.store.reviewBriefs.insertOp({ ...seed, idempotency_key: request.idempotencyKey, payload_hash: createHash("sha256").update(JSON.stringify(canonical)).digest("hex") });
      if (longBatch) {
        const bytes = (items: typeof historical) => Buffer.byteLength(JSON.stringify({
          annotations: items.map((item) => ({ ...item, sectionHeading: "Checks", quote: "" })), note: "", choiceNotes: [],
        }));
        expect(bytes(batch("[REDACTED]Z".repeat(300)))).toBeGreaterThan(32 * 1024);
        expect(bytes(historical)).toBeLessThanOrEqual(32 * 1024);
      }
      f.desk.store.setKnownSecrets(() => testCase.secrets);
    } else {
      f.desk.store.setKnownSecrets(() => testCase.secrets);
      receipt = await json(await decide(request));
      expect(f.desk.store.reviewBriefs.listAnnotations(brief.id).map(({ body }) => body)).toEqual([testCase.storedNote]);
    }
    const saved = f.desk.store.reviewBriefs.getOp(brief.id, request.idempotencyKey)!;
    const activities = f.desk.store.collaboration.listActivity(task.id);
    const rows = f.desk.store.reviewBriefs.listAnnotations(brief.id);
    expect(activities.filter(({ kind }) => kind === "review_brief_asked")).toHaveLength(1);
    if (testCase.status === 200) {
      const replay = await json<Receipt>(await decide(request));
      expect(replay.commentId).toBe(receipt.commentId);
      expect(replay.brief.id).toBe(receipt.brief.id);
      expect(replay.createdAnnotations.map(({ id }) => id)).toEqual(receipt.createdAnnotations.map(({ id }) => id));
    } else {
      await error(await decide(request), 409, "idempotency_conflict");
    }
    if (!longBatch) await error(await decide({ ...request, note: "changed" in testCase ? testCase.changed : "Changed text" }), 409, "idempotency_conflict");
    await error(await decide({ ...request, notifyCurrentRun: true }), 409, "idempotency_conflict");
    await error(await decide(request, surface === "human" ? "agent" : "human"), 409, "idempotency_conflict");
    if (longBatch) {
      for (const invalid of [
        { ...request, idempotencyKey: "new" }, { ...request, idempotencyKey: undefined },
        { ...request, idempotencyKey: "new", annotations: batch("批".repeat(1200)) },
      ]) {
        expect(await json(await decide(invalid), 400)).toMatchObject({ error: { code: "bad_field", message: expect.stringContaining("32 KiB") } });
      }
      expect(f.desk.store.reviewBriefs.getOp(brief.id, "new")).toBeNull();
    }
    expect(f.desk.store.reviewBriefs.getOp(brief.id, request.idempotencyKey)).toEqual(saved);
    expect(f.desk.store.reviewBriefs.listAnnotations(brief.id)).toEqual(rows);
    expect(f.desk.store.collaboration.listActivity(task.id)).toEqual(activities);
  });
});

it.each(["human", "agent"] as const)("keeps %s sensitive setup decision replay immutable and filters internal history from one-hop context", async (surface) => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Brief parent", stage: { allowAgentSubmitSetupProposal: true }, start: true });
  const child = await f.makeTask({ title: "Linked child" });
  const token = task.runToken!;
  await json(await f.human("POST", `${task.path}/links`, { targetTaskId: child.id, relation: "parent_of" }), 201);
  const notes = await json<{ comment: CommentDto }>(await f.human("POST", `${task.path}/comments`, { body: "Ordinary collaboration note" }), 201);
  const briefs = `${task.path}/briefs`;
  expect(await json(await f.human("GET", briefs))).toEqual({ briefs: [], activeBrief: null });
  expect(await json(await f.agent(token, "GET", briefs))).toEqual({ briefs: [], activeBrief: null });
  const section = { id: "checks", heading: "Checks", body: "Comparison awaiting a second sample.", summary: "Sample comparison" };
  const { brief } = await json<{ brief: ReviewBriefDetailDto }>(await f.agent(token, "POST", briefs, {
    title: "Readout", bottomLine: "Collect another sample", approvalEffect: "continue_stage", sections: [section],
  }), 201);
  const briefPath = `${briefs}/${brief.id}`;
  const decision = {
    action: "ask", expectedStageId: task.stageId, expectedRunId: task.runId, expectedRev: 1, expectedStatus: "pending_review",
    idempotencyKey: "baseline-ask", notifyCurrentRun: false,
    annotations: [{ anchorType: "excerpt", sectionId: section.id, quote: "a second sample", body: `Where is the second sample for ${FIXTURE_SECRET}?` }],
  };
  const decide = (body: object) => surface === "human"
    ? f.human("POST", `${briefPath}/decide`, body)
    : f.agent(f.admin, "POST", `${briefPath}/decide`, body);
  await error(await f.agent(token, "POST", `${briefPath}/decide`, decision), 403, "forbidden");
  expect(f.desk.store.reviewBriefs.getOp(brief.id, decision.idempotencyKey)).toBeNull();
  type Receipt = { brief: ReviewBriefDetailDto; commentId: string; createdAnnotations: ReviewBriefDetailDto["annotations"] };
  const receipt = await json<Receipt>(await decide(decision));
  const maskedBody = "Where is the second sample for [REDACTED]?";
  expect(receipt).toMatchObject({
    brief: { id: brief.id, title: "Readout", bottomLine: "Collect another sample", status: "pending_review", revision: { title: "Readout", bottomLine: "Collect another sample", sections: [section] } },
    createdAnnotations: [{ sectionId: "checks", sectionHeading: "Checks", quote: "a second sample", body: maskedBody, status: "open", submittedCommentId: receipt.commentId }],
  });
  expect(receipt).not.toHaveProperty("notification");
  const savedOp = f.desk.store.reviewBriefs.getOp(brief.id, decision.idempotencyKey)!;
  // Pin the persisted format so replay stays compatible with operations written by this baseline.
  const canonicalPayload = JSON.stringify({
    action: "ask", expectedStageId: task.stageId, expectedRunId: task.runId, expectedRev: 1, expectedStatus: "pending_review",
    choices: [], annotations: [{ anchorType: "excerpt", sectionId: "checks", sectionHeading: "Checks", quote: "a second sample", body: maskedBody }],
    note: "", targetStageId: null, notifyCurrentRun: false,
  });
  expect(savedOp.payload_hash).toBe(createHash("sha256").update(canonicalPayload).digest("hex"));
  expect(JSON.parse(savedOp.response_json)).toEqual({ brief: receipt.brief, commentId: receipt.commentId, createdAnnotations: receipt.createdAnnotations });
  const before = f.desk.store.collaboration.listComments(task.id).map(({ id }) => id);
  expect(before).toContain(receipt.commentId);

  const ann = receipt.createdAnnotations[0]!;
  const patch = { status: "addressed" };
  const patchPath = `${briefPath}/annotations/${ann.id}`;
  const patched = surface === "human" ? await f.human("PATCH", patchPath, patch) : await f.agent(f.admin, "PATCH", patchPath, patch);
  expect(await json(patched)).toMatchObject({ annotation: { id: ann.id, status: "addressed" }, brief: { annotations: [{ id: ann.id, status: "addressed" }] } });
  const current = await json(await f.agent(token, "GET", `${briefPath}?annotationFilter=addressed`));
  expect(current).toMatchObject({ brief: { id: brief.id, annotations: [{ id: ann.id, status: "addressed" }] } });
  expect(await f.mcp(token, "get_review_brief", { briefId: brief.id, annotationFilter: "addressed" })).toEqual(current);
  const currentBrief = await json(await f.agent(token, "GET", briefPath));
  const activities = f.desk.store.collaboration.listActivity(task.id);
  expect(activities.filter(({ kind }) => kind === "review_brief_asked")).toHaveLength(1);
  const replay = await json<Receipt>(await decide(decision));
  expect(replay).toMatchObject({ brief: receipt.brief, createdAnnotations: receipt.createdAnnotations, commentId: receipt.commentId });
  expect(replay).not.toHaveProperty("notification");
  await error(await f.agent(token, "POST", `${briefPath}/decide`, decision), 403, "forbidden");
  await error(await decide({ ...decision, note: "Different input under the same key" }), 409, "idempotency_conflict");
  const oversizedKey = "oversized-new-ask";
  const oversized = await decide({
    ...decision, idempotencyKey: oversizedKey,
    annotations: Array.from({ length: 9 }, () => ({ anchorType: "section", sectionId: section.id, body: "批".repeat(1400) })),
  });
  expect(await json(oversized, 400)).toMatchObject({ error: { code: "bad_field", message: expect.stringContaining("32 KiB") } });
  expect(f.desk.store.reviewBriefs.getOp(brief.id, oversizedKey)).toBeNull();
  expect(f.desk.store.reviewBriefs.getOp(brief.id, decision.idempotencyKey)).toEqual(savedOp);
  expect(f.desk.store.collaboration.listComments(task.id).map(({ id }) => id)).toEqual(before);
  expect(await json(await f.agent(token, "GET", briefPath))).toEqual(currentBrief);
  expect(f.desk.store.collaboration.listActivity(task.id)).toEqual(activities);

  for (const mode of ["", "?mode=full", "?mode=stage"]) {
    const context = await json(await f.agent(f.admin, "GET", `${child.path}/context${mode}`));
    const parent = { id: task.id, title: "Brief parent", currentStageName: STAGE_NAME };
    expect(context).toMatchObject({ parents: [parent], links: [{ relation: "parent_of", peer: parent }] });
  }
  const own = await json(await f.agent(token, "GET", `${task.path}/context?mode=full`));
  expect(own).toMatchObject({ comments: expect.arrayContaining([expect.objectContaining({ id: receipt.commentId })]) });
  for (const mode of [undefined, "full"] as const) {
    const linked = await json(await f.agent(f.admin, "GET", `${child.path}/linked/${task.id}${mode ? `?mode=${mode}` : ""}`));
    expect(linked).toMatchObject({ task: { id: task.id }, comments: [{ id: notes.comment.id, body: notes.comment.body }], commentsMeta: { total: 1, hasMore: false } });
    expect(linked).not.toHaveProperty("parents");
    expect(linked).not.toHaveProperty("links.0.latestDelivery");
    expect(await f.mcp(f.admin, "get_linked_task", { taskId: child.id, linkedTaskId: task.id, mode })).toMatchObject({ comments: [{ id: notes.comment.id }], commentsMeta: { total: 1 } });
  }
  await error(await f.agent(token, "GET", `${child.path}/linked/${task.id}?mode=full`), 403, "forbidden");
});

it("redacts parallel parent, stage, handoff, rejection and comment projections across Agent REST and MCP contexts", async () => {
  const f = await fixture();
  const stage0Name = `Build ${FIXTURE_SECRET}`;
  const stage1Name = `Review ${FIXTURE_SECRET}`;
  const projectName = `Project ${FIXTURE_SECRET}`;
  const at = "2026-02-03T00:00:00.000Z";
  const { project } = await json<{ project: { id: string } }>(await f.human("POST", "/projects", {
    name: projectName, defaultConnectionId: f.connectionId, defaultCwd: "/repo",
  }), 201);
  const parentTemplateId = (await json<{ template: { id: string } }>(await f.human("POST", "/templates", {
    name: "Parent workflow", catalogConnectionId: f.connectionId,
    stages: [{
      position: 0, name: `Parent ${FIXTURE_SECRET}`, kind: "agent", provider: "codex/gpt", autoAdvance: true,
      promptTemplate: `Parent prompt ${FIXTURE_SECRET}`,
    }],
  }), 201)).template.id;
  const childTemplateId = (await json<{ template: { id: string } }>(await f.human("POST", "/templates", {
    name: "Child workflow", catalogConnectionId: f.connectionId,
    stages: [
      {
        position: 0, name: stage0Name, kind: "agent", provider: "codex/gpt", autoAdvance: true,
        promptTemplate: `Build prompt ${FIXTURE_SECRET}`,
      },
      {
        position: 1, name: stage1Name, kind: "agent", provider: "codex/gpt", autoAdvance: true,
        defaultRejectPosition: 0, promptTemplate: `Review prompt ${FIXTURE_SECRET}`,
      },
    ],
  }), 201)).template.id;

  const parent = await json<{ task: { id: string } }>(await f.human("POST", "/tasks", {
    projectId: project.id, templateId: parentTemplateId, title: `Parent title ${FIXTURE_SECRET}`,
    description: `Parent description ${FIXTURE_SECRET}`, acceptanceCriteria: `Parent criterion ${FIXTURE_SECRET}`,
  }), 201);
  const parentId = parent.task.id;
  const parentPath = `/tasks/${parentId}`;
  bindTaskSnapshot(f.desk.store, parentId, parentTemplateId);
  await json(await f.human("POST", `${parentPath}/start`, {}));
  const parentStageId = f.desk.store.workflow.listTaskStages(parentId)[0]!.id;
  const parentRunId = f.desk.store.tasks.getTask(parentId)!.current_run_id!;

  const child = await json<{ task: { id: string } }>(await f.human("POST", "/tasks", {
    projectId: project.id, templateId: childTemplateId, title: `Child title ${FIXTURE_SECRET}`,
    description: `Child description ${FIXTURE_SECRET}`, acceptanceCriteria: `Child criterion ${FIXTURE_SECRET}`,
  }), 201);
  const childId = child.task.id;
  const childPath = `/tasks/${childId}`;
  bindTaskSnapshot(f.desk.store, childId, childTemplateId);
  await json(await f.human("POST", `${childPath}/start`, {}));
  const childToken0 = f.desk.session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
  await json(await f.agent(childToken0, "POST", `${childPath}/deliver`, { summary: "Stage zero delivered" }));
  const childStages = f.desk.store.workflow.listTaskStages(childId);
  const stage0 = childStages[0]!;
  const stage1 = childStages[1]!;
  const childToken1 = f.desk.session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
  const childTaskRow = f.desk.store.tasks.getTask(childId)!;
  const childRunId = childTaskRow.current_run_id!;

  f.desk.store.tasks.updateTask(childId, { next_action: `Next ${FIXTURE_SECRET}`, updated_at: at });
  const rawHandoff = {
    kind: "model_switch_respawn", fromProvider: "p1", toProvider: "p2", fromCandidateIndex: 0, toCandidateIndex: 1,
    reason: `Handoff reason ${FIXTURE_SECRET}`, lastMessage: `Handoff last ${FIXTURE_SECRET}`,
    previousAgentId: "agt_prev", switchedAt: at,
  };
  const rawRejection = {
    commentId: "cmt_reject", sourceRunId: "run_prev", sourceStageId: stage0.id,
    sourceStageName: `Rejected from ${FIXTURE_SECRET}`, actorType: "agent", actorName: `Rejector ${FIXTURE_SECRET}`,
    reason: `Rejected because ${FIXTURE_SECRET}`, at,
  };
  f.desk.store.runs.updateStageRun(childRunId, {
    handoff_json: JSON.stringify(rawHandoff),
    paseo_agent_title: `Run agent ${FIXTURE_SECRET}`, paseo_unreachable_reason: `Unreachable ${FIXTURE_SECRET}`,
    delivery_summary: `Run summary ${FIXTURE_SECRET}`, last_message: `Run last ${FIXTURE_SECRET}`,
    error: `Run error ${FIXTURE_SECRET}`, updated_at: at,
    fallback_history_json: JSON.stringify([{
      fromProvider: "a", toProvider: "b", reason: `Fallback ${FIXTURE_SECRET}`, switchedAt: at, mode: "respawn",
    }]),
  });
  f.desk.store.db.prepare("UPDATE stage_runs SET rejection_json = ? WHERE id = ?").run(JSON.stringify(rawRejection), childRunId);

  await json(await f.human("POST", `${parentPath}/links`, { targetTaskId: childId, relation: "parent_of" }), 201);
  f.desk.store.tasks.insertTaskLink({
    id: "lnk_blocks_child_parent", source_task_id: childId, target_task_id: parentId, relation: "blocks",
    unlock_stage_id: stage1.id, created_by: "Owner", created_at: at,
  });
  const parentDelivery = `${FIXTURE_SECRET.repeat(3)} ${"p".repeat(120)}`;
  const redactedParentDelivery = parentDelivery.split(FIXTURE_SECRET).join("[REDACTED]");
  const usage = JSON.stringify({ usage_segments: [{
    paseoAgentId: "agt_usage", endpoint: `${f.connectionId}:0`, segmentSeq: 0, baseline: null, baselineIncomplete: true,
    latest: { inputTokens: 40, contextWindowUsedTokens: 25, contextWindowMaxTokens: 100 }, observedAt: at,
  }] });
  f.desk.store.runs.updateStageRun(parentRunId, { status: "delivered", delivery_summary: parentDelivery, usage_json: usage, updated_at: at });
  f.desk.store.runs.updateStageRun(childRunId, { usage_json: usage, updated_at: at });

  const artifactHref = "https://example.test/artifact#keep";
  const { artifact } = await json<{ artifact: { id: string } }>(await f.human("POST", `${childPath}/artifacts`, {
    label: `Artifact ${FIXTURE_SECRET}`, href: artifactHref,
  }), 201);
  const parentComment = await json<{ comment: CommentDto }>(await f.human("POST", `${parentPath}/comments`, {
    body: `Parent note ${FIXTURE_SECRET}`,
  }), 201);
  const { secret: actor } = await json<{ secret: string }>(await f.human("POST", "/tokens", {
    name: `Actor ${FIXTURE_SECRET}`,
  }), 201);
  await json(await f.agent(actor, "POST", `${childPath}/comments`, {
    body: `Open follow-up ${FIXTURE_SECRET}`, kind: "question",
  }), 201);
  await json(await f.agent(actor, "POST", `${childPath}/comments`, {
    body: `Decision body ${FIXTURE_SECRET}`, summary: `Decision summary ${FIXTURE_SECRET}`, kind: "decision",
  }), 201);
  const { brief } = await json<{ brief: ReviewBriefDetailDto }>(await f.agent(childToken1, "POST", `${childPath}/briefs`, {
    title: "Stage brief", bottomLine: `Brief bottom ${FIXTURE_SECRET}`, approvalEffect: "continue_stage",
    sections: [{ id: "s1", heading: "Section", body: "Body" }],
  }), 201);
  expect(brief.bottomLine).toBe("Brief bottom [REDACTED]");

  const stageRest = await json<Record<string, unknown>>(await f.agent(childToken1, "GET", `${childPath}/context?mode=stage&includeOmitted=true`));
  const stageMcp = await f.mcp(childToken1, "get_task_context", {
    taskId: childId, mode: "stage", includeOmitted: true,
  }) as Record<string, unknown>;
  for (const ctx of [stageRest, stageMcp]) {
    expect(ctx).toMatchObject({
      task: {
        id: childId, projectId: project.id, title: "Child title [REDACTED]", projectName: "Project [REDACTED]",
        description: "Child description [REDACTED]", acceptanceCriteria: "Child criterion [REDACTED]",
        nextAction: "Next [REDACTED]",
      },
      currentRun: { id: childRunId, taskStageId: stage1.id, stageName: "Review [REDACTED]" },
      currentStage: { id: stage1.id, name: "Review [REDACTED]", promptTemplate: "Review prompt [REDACTED]" },
      stagesSummary: [
        { id: stage0.id, position: 0, name: "Build [REDACTED]" },
        { id: stage1.id, position: 1, name: "Review [REDACTED]" },
      ],
      rules: {
        defaultRejectStage: { id: stage0.id, name: "Build [REDACTED]", position: 0 },
        rejectGuidance: expect.stringContaining("Build [REDACTED]"),
      },
      rejection: {
        commentId: "cmt_reject", sourceRunId: "run_prev", sourceStageId: stage0.id,
        sourceStageName: "Rejected from [REDACTED]", actorName: "Rejector [REDACTED]",
        reason: "Rejected because [REDACTED]", actorType: "agent",
      },
      handoff: {
        kind: "model_switch_respawn", fromProvider: "p1", toProvider: "p2", fromCandidateIndex: 0, toCandidateIndex: 1,
        reason: "Handoff reason [REDACTED]", lastMessage: "Handoff last [REDACTED]", previousAgentId: "agt_prev",
      },
      artifacts: [{ id: artifact.id, label: "Artifact [REDACTED]", href: artifactHref }],
      links: expect.arrayContaining([
        expect.objectContaining({
          relation: "parent_of", unlockStageName: null,
          peer: expect.objectContaining({
            id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
            currentStageName: "Parent [REDACTED]",
          }),
        }),
        expect.objectContaining({
          relation: "blocks", unlockStageId: stage1.id, unlockStageName: "Review [REDACTED]",
          peer: expect.objectContaining({
            id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
            currentStageName: "Parent [REDACTED]",
          }),
        }),
      ]),
      parents: [{
        id: parentId, title: "Parent title [REDACTED]", projectId: project.id, projectName: "Project [REDACTED]",
        status: expect.any(String), workflowState: expect.any(String), currentStageName: "Parent [REDACTED]",
      }],
      reviewBrief: { id: brief.id, bottomLine: "Brief bottom [REDACTED]" },
      commentContext: {
        activeDecisions: expect.arrayContaining([
          expect.objectContaining({ summary: "Decision summary [REDACTED]", actorName: "Actor [REDACTED]" }),
        ]),
        openFollowUps: expect.arrayContaining([
          expect.objectContaining({ summary: "Open follow-up [REDACTED]", actorName: "Actor [REDACTED]" }),
        ]),
      },
    });
    expect(JSON.stringify(ctx)).not.toContain(FIXTURE_SECRET);
  }

  for (const mode of [undefined, "full"] as const) {
    const query = mode ? `?mode=${mode}` : "";
    const rest = await json<Record<string, unknown>>(await f.agent(f.admin, "GET", `${childPath}/context${query}`));
    const mcp = await f.mcp(f.admin, "get_task_context", { taskId: childId, ...(mode ? { mode } : {}) }) as Record<string, unknown>;
    for (const ctx of [rest, mcp]) {
      expect(ctx).toMatchObject({
        task: {
          id: childId, title: "Child title [REDACTED]", projectName: "Project [REDACTED]",
          description: "Child description [REDACTED]", acceptanceCriteria: "Child criterion [REDACTED]",
          nextAction: "Next [REDACTED]",
        },
        stages: [
          expect.objectContaining({ id: stage0.id, name: "Build [REDACTED]" }),
          expect.objectContaining({ id: stage1.id, name: "Review [REDACTED]" }),
        ],
        runs: expect.arrayContaining([
          expect.objectContaining({ stageName: "Build [REDACTED]", deliveredBy: "Build [REDACTED] #1" }),
          expect.objectContaining({
            id: childRunId, stageName: "Review [REDACTED]", paseoAgentTitle: "Run agent [REDACTED]",
            deliverySummary: "Run summary [REDACTED]", deliveredBy: null, lastMessage: "Run last [REDACTED]",
            error: "Run error [REDACTED]", paseoUnreachableReason: "Unreachable [REDACTED]",
            fallbackHistory: [expect.objectContaining({ reason: "Fallback [REDACTED]" })],
          }),
        ]),
        comments: expect.arrayContaining([
          expect.objectContaining({
            actorName: "Actor [REDACTED]", body: "Open follow-up [REDACTED]", summary: "Open follow-up [REDACTED]",
          }),
          expect.objectContaining({
            actorName: "Actor [REDACTED]", body: "Decision body [REDACTED]", summary: "Decision summary [REDACTED]",
          }),
        ]),
        artifacts: [{ id: artifact.id, label: "Artifact [REDACTED]", href: artifactHref }],
        parents: [{
          id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
          currentStageName: "Parent [REDACTED]",
        }],
        links: expect.arrayContaining([
          expect.objectContaining({
            relation: "parent_of", unlockStageName: null,
            peer: expect.objectContaining({
              id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
              currentStageName: "Parent [REDACTED]",
            }),
          }),
          expect.objectContaining({
            relation: "blocks", unlockStageName: "Review [REDACTED]",
            peer: expect.objectContaining({
              id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
              currentStageName: "Parent [REDACTED]",
            }),
          }),
        ]),
      });
      if (mode === "full") {
        expect(ctx).toMatchObject({
          evidences: [],
          acceptanceChecklist: [{ text: "Child criterion [REDACTED]", checked: false }],
          costSummary: { contextWindow: { runId: childRunId, stageName: "Review [REDACTED]", usedTokens: 25, maxTokens: 100, observedAt: at } },
        });
      }
      const links = (ctx as { links: Array<{ relation: string; latestDelivery?: string | null; latestDeliveryTruncated?: boolean; latestDeliveryLength?: number | null }> }).links;
      for (const link of links) {
        expect(link.latestDelivery).toBe(redactedParentDelivery);
        if (mode === "full") {
          expect(link).not.toHaveProperty("latestDeliveryTruncated");
        } else {
          expect(link).toMatchObject({
            latestDeliveryTruncated: false,
            latestDeliveryLength: redactedParentDelivery.length,
          });
        }
      }
      expect(JSON.stringify(ctx)).not.toContain(FIXTURE_SECRET);
    }
  }

  for (const mode of [undefined, "full"] as const) {
    const query = mode ? `?mode=${mode}` : "";
    const rest = await json<Record<string, unknown>>(await f.agent(f.admin, "GET", `${childPath}/linked/${parentId}${query}`));
    const mcp = await f.mcp(f.admin, "get_linked_task", {
      taskId: childId, linkedTaskId: parentId, ...(mode ? { mode } : {}),
    }) as Record<string, unknown>;
    for (const linked of [rest, mcp]) {
      expect(linked).not.toHaveProperty("parents");
      expect(linked).toMatchObject({
        task: {
          id: parentId, title: "Parent title [REDACTED]", projectName: "Project [REDACTED]",
          description: "Parent description [REDACTED]", acceptanceCriteria: "Parent criterion [REDACTED]",
        },
        stages: [expect.objectContaining({ id: parentStageId, name: "Parent [REDACTED]" })],
        runs: [expect.objectContaining({
          id: parentRunId, stageName: "Parent [REDACTED]", deliverySummary: redactedParentDelivery,
        })],
        comments: [expect.objectContaining({
          id: parentComment.comment.id, body: "Parent note [REDACTED]", summary: "Parent note [REDACTED]",
        })],
        links: expect.arrayContaining([
          expect.objectContaining({
            relation: "parent_of", unlockStageName: null,
            peer: expect.objectContaining({
              id: childId, title: "Child title [REDACTED]", projectName: "Project [REDACTED]",
              currentStageName: "Review [REDACTED]",
            }),
          }),
          expect.objectContaining({
            relation: "blocks", unlockStageName: "Review [REDACTED]",
            peer: expect.objectContaining({
              id: childId, title: "Child title [REDACTED]", projectName: "Project [REDACTED]",
              currentStageName: "Review [REDACTED]",
            }),
          }),
        ]),
      });
      if (mode === "full") expect(linked).toMatchObject({
        costSummary: { contextWindow: { runId: parentRunId, stageName: "Parent [REDACTED]", usedTokens: 25, maxTokens: 100, observedAt: at } },
      });
      expect(JSON.stringify(linked)).not.toContain(FIXTURE_SECRET);
    }
  }

  const freshChild = f.desk.store.tasks.getTask(childId)!;
  f.desk.store.db.prepare("UPDATE stage_runs SET reused_body_hash = ?, updated_at = ? WHERE id = ?").run(taskBodyHash(freshChild), at, childRunId);
  const omitted = await json<Record<string, unknown>>(await f.agent(f.admin, "GET", `${childPath}/context?mode=stage`));
  expect(omitted).toMatchObject({
    task: {
      descriptionInSession: true, descriptionLength: freshChild.description.length,
      acceptanceCriteriaInSession: true, acceptanceCriteriaLength: freshChild.acceptance_criteria.length,
    },
  });
  expect(omitted.task).not.toHaveProperty("description");
  expect(omitted.task).not.toHaveProperty("acceptanceCriteria");
  expect(JSON.stringify(omitted)).not.toContain(FIXTURE_SECRET);
});

it("redacts stored history fields on Human and Agent REST details and stage-run pages without changing raw rows", async () => {
  const f = await fixture();
  const rawDescription = `Exact description ${FIXTURE_SECRET}`;
  const rawPrompt = `Exact prompt ${FIXTURE_SECRET}`;
  const task = await f.makeTask({
    title: "History detail", description: rawDescription, acceptanceCriteria: "Check one",
    stage: { name: `Stage ${FIXTURE_SECRET}`, promptTemplate: rawPrompt }, start: true,
  });
  const at = "2026-02-04T00:00:00.000Z";
  const rawDelivery = `${FIXTURE_SECRET.repeat(3)} ${"d".repeat(120)}`;
  const redactedDelivery = rawDelivery.split(FIXTURE_SECRET).join("[REDACTED]");
  f.desk.store.collaboration.insertActivity({
    id: "act_detail_raw", task_id: task.id, actor_type: "agent", actor_name: `Actor ${FIXTURE_SECRET}`,
    kind: "note", body: `Activity ${FIXTURE_SECRET}`, created_at: at,
  });
  f.desk.store.tasks.insertAssociation({
    id: "asc_detail_raw", task_id: task.id, connection_id: f.connectionId, agent_id: "agt_detail",
    agent_title: `Assoc ${FIXTURE_SECRET}`, created_at: at,
  });
  f.desk.store.tasks.insertDispatch({
    id: "dsp_detail_raw", task_id: task.id, connection_id: f.connectionId, agent_id: "agt_detail",
    agent_title: `Dispatch ${FIXTURE_SECRET}`, idempotency_key: "dispatch-detail-raw", message_id: "msg_detail",
    prompt: "private", state: "turn_finished", paseo_status: "idle",
    last_message: `Last ${FIXTURE_SECRET}`, error: `Error ${FIXTURE_SECRET}`, allow_interrupt: 0,
    created_at: at, updated_at: at,
  });
  f.desk.store.runs.updateStageRun(task.runId!, {
    paseo_agent_title: `Run agent ${FIXTURE_SECRET}`,
    fallback_history_json: JSON.stringify([{
      fromProvider: "a", toProvider: "b", reason: `Fallback ${FIXTURE_SECRET}`, switchedAt: at, mode: "respawn",
    }]),
    delivery_summary: rawDelivery, last_message: `Run last ${FIXTURE_SECRET}`,
    error: `Run error ${FIXTURE_SECRET}`, paseo_unreachable_reason: `Unreachable ${FIXTURE_SECRET}`, updated_at: at,
  });

  type RunFields = {
    id: string; paseoAgentTitle: string | null; fallbackHistory: Array<{ reason: string }>;
    deliverySummary: string | null; lastMessage: string | null; error: string | null;
    paseoUnreachableReason: string | null;
  };
  type HistoryDetail = {
    task: { id: string; description: string; acceptanceCriteria: string };
    stages: Array<{ id: string; name: string; promptTemplate: string }>;
    activity: Array<{ id: string; actorName: string; body: string }>;
    associations: Array<{ id: string; agentTitle: string }>;
    dispatches: Array<{ id: string; agentTitle: string; lastMessage: string | null; error: string | null }>;
    runs: RunFields[];
  };
  for (const response of await Promise.all([f.human("GET", task.path), f.agent(f.admin, "GET", task.path)])) {
    const detail = await json<HistoryDetail>(response);
    expect(detail.task).toMatchObject({ id: task.id, description: rawDescription, acceptanceCriteria: "Check one" });
    expect(detail.stages).toEqual([expect.objectContaining({
      id: task.stageId, name: `Stage ${FIXTURE_SECRET}`, promptTemplate: rawPrompt,
    })]);
    expect(detail.activity).toEqual(expect.arrayContaining([expect.objectContaining({
      id: "act_detail_raw", actorName: "Actor [REDACTED]", body: "Activity [REDACTED]",
    })]));
    expect(detail.associations).toEqual([expect.objectContaining({
      id: "asc_detail_raw", agentTitle: "Assoc [REDACTED]",
    })]);
    expect(detail.dispatches).toEqual([expect.objectContaining({
      id: "dsp_detail_raw", agentTitle: "Dispatch [REDACTED]",
      lastMessage: "Last [REDACTED]", error: "Error [REDACTED]",
    })]);
    expect(detail.runs).toEqual(expect.arrayContaining([expect.objectContaining({
      id: task.runId, paseoAgentTitle: "Run agent [REDACTED]", deliverySummary: redactedDelivery,
      lastMessage: "Run last [REDACTED]", error: "Run error [REDACTED]",
      paseoUnreachableReason: "Unreachable [REDACTED]",
      fallbackHistory: [expect.objectContaining({ reason: "Fallback [REDACTED]" })],
    })]));
  }

  type RunsPage = {
    runs: Array<RunFields & { stageName: string; deliverySummaryLength: number | null; truncated: boolean }>;
    total: number;
  };
  const runsRest = await json<RunsPage>(await f.agent(f.admin, "GET", `${task.path}/runs`));
  const runsMcp = await f.mcp(f.admin, "get_stage_runs", { taskId: task.id }) as RunsPage;
  for (const page of [runsRest, runsMcp]) {
    expect(page).toMatchObject({
      total: 1,
      runs: [expect.objectContaining({
        id: task.runId, stageName: "Stage [REDACTED]", paseoAgentTitle: "Run agent [REDACTED]",
        deliverySummary: redactedDelivery, deliverySummaryLength: redactedDelivery.length, truncated: false,
        fallbackHistory: [expect.objectContaining({ reason: "Fallback [REDACTED]" })],
        lastMessage: "Run last [REDACTED]", error: "Run error [REDACTED]",
        paseoUnreachableReason: "Unreachable [REDACTED]",
      })],
    });
    expect(JSON.stringify(page)).not.toContain(FIXTURE_SECRET);
  }
  const runsFull = await json<RunsPage>(await f.agent(f.admin, "GET", `${task.path}/runs?full=1`));
  expect(runsFull.runs[0]).toMatchObject({
    stageName: "Stage [REDACTED]", deliverySummary: redactedDelivery, truncated: false,
  });
  expect(JSON.stringify(runsFull)).not.toContain(FIXTURE_SECRET);

  expect(f.desk.store.tasks.listAssociations(task.id)[0]?.agent_title).toBe(`Assoc ${FIXTURE_SECRET}`);
  expect(f.desk.store.tasks.getDispatch("dsp_detail_raw")?.error).toBe(`Error ${FIXTURE_SECRET}`);
  expect(f.desk.store.runs.getStageRun(task.runId!)?.delivery_summary).toBe(rawDelivery);
  expect(f.desk.store.tasks.getTask(task.id)?.description).toBe(rawDescription);
});

it("redacts evidence, evidence references and acceptance checklist text across details, contexts and write receipts while keeping keys and SHAs", async () => {
  const f = await fixture();
  const rawDescription = `Description ${FIXTURE_SECRET}`;
  const rawCriteria = `Review ${FIXTURE_SECRET}\nCheck ${FIXTURE_SECRET}`;
  const task = await f.makeTask({
    title: "Evidence task", description: rawDescription, acceptanceCriteria: rawCriteria,
    stage: { name: `Stage ${FIXTURE_SECRET}`, promptTemplate: `Prompt ${FIXTURE_SECRET}` }, start: true,
  });
  const commitSha = "a8d698dad9d25fbe37c7675640ce0affb7c20ec5";
  const adminActor = (await json<{ secret: string }>(await f.human("POST", "/tokens", {
    name: `Evidence ${FIXTURE_SECRET}`,
  }), 201)).secret;

  type EvidenceFields = {
    id: string; title: string; summary: string; command: string | null; commitSha: string | null;
    filesChanged: string[]; stageName: string | null; actorName: string;
    criteriaRefs: Array<{ itemKey: string; index: number; currentItemKey: string | null; status: string; note: string }>;
  };
  type ChecklistFields = {
    itemKey: string; index: number; text: string; checked: boolean; latestEvidenceStatus: string | null;
  };
  type HumanEvidenceDetail = {
    task: { description: string };
    stages: Array<{ name: string; promptTemplate: string }>;
    evidencePack: { evidences: EvidenceFields[] };
    acceptanceChecklist: ChecklistFields[];
    acceptanceChecklistRevision: number;
  };
  type EvidenceDetail = {
    task: { title: string; description: string; acceptanceCriteria: string };
    stages: Array<{ name: string; promptTemplate: string }>;
    evidences: EvidenceFields[];
    acceptanceChecklist: ChecklistFields[];
  };

  const humanBefore = await json<HumanEvidenceDetail>(await f.human("GET", task.path));
  expect(humanBefore.task.description).toBe(rawDescription);
  expect(humanBefore.stages[0]).toMatchObject({
    name: `Stage ${FIXTURE_SECRET}`, promptTemplate: `Prompt ${FIXTURE_SECRET}`,
  });
  expect(humanBefore.acceptanceChecklist).toEqual([
    expect.objectContaining({ index: 1, text: "Review [REDACTED]", checked: false }),
    expect.objectContaining({ index: 2, text: "Check [REDACTED]", checked: false }),
  ]);
  const firstKey = humanBefore.acceptanceChecklist[0]!.itemKey;
  const secondKey = humanBefore.acceptanceChecklist[1]!.itemKey;
  const revision = humanBefore.acceptanceChecklistRevision;

  const restBefore = await json<EvidenceDetail>(await f.agent(f.admin, "GET", task.path));
  expect(restBefore.task).toMatchObject({
    title: "Evidence task", description: rawDescription, acceptanceCriteria: rawCriteria,
  });
  expect(restBefore.stages[0]).toMatchObject({
    name: `Stage ${FIXTURE_SECRET}`, promptTemplate: `Prompt ${FIXTURE_SECRET}`,
  });
  expect(restBefore.acceptanceChecklist).toEqual([
    expect.objectContaining({ itemKey: firstKey, text: "Review [REDACTED]", checked: false }),
    expect.objectContaining({ itemKey: secondKey, text: "Check [REDACTED]", checked: false }),
  ]);

  const evidencePath = `${task.path}/evidences`;
  const posted = await json<{ evidence: EvidenceFields }>(await f.agent(task.runToken!, "POST", evidencePath, {
    kind: "check", title: `Title ${FIXTURE_SECRET}`, summary: `Summary ${FIXTURE_SECRET}`,
    command: `bun test ${FIXTURE_SECRET}`, commitSha,
    filesChanged: [`src/${FIXTURE_SECRET}.ts`],
    criteriaRefs: [{ index: 1, status: "met", note: `Note ${FIXTURE_SECRET}` }],
  }), 201);
  expect(posted.evidence).toMatchObject({
    title: "Title [REDACTED]", summary: "Summary [REDACTED]", command: "bun test [REDACTED]",
    commitSha, filesChanged: ["src/[REDACTED].ts"], stageName: "Stage [REDACTED]",
    criteriaRefs: [{ itemKey: firstKey, index: 1, currentItemKey: firstKey, status: "met", note: "Note [REDACTED]" }],
  });
  expect(JSON.stringify(posted.evidence)).not.toContain(FIXTURE_SECRET);

  const mcpPosted = await f.mcp(adminActor, "add_evidence", {
    taskId: task.id, stageRunId: task.runId, kind: "review", title: `MCP title ${FIXTURE_SECRET}`,
    summary: `MCP summary ${FIXTURE_SECRET}`, command: `mcp cmd ${FIXTURE_SECRET}`,
    filesChanged: [`mcp ${FIXTURE_SECRET}.ts`], commitSha: "b".repeat(40),
    criteriaRefs: [{ index: 2, status: "met", note: `MCP note ${FIXTURE_SECRET}` }],
  }) as { evidence: EvidenceFields };
  expect(mcpPosted.evidence).toMatchObject({
    title: "MCP title [REDACTED]", summary: "MCP summary [REDACTED]", command: "mcp cmd [REDACTED]",
    commitSha: "b".repeat(40), filesChanged: ["mcp [REDACTED].ts"], stageName: "Stage [REDACTED]",
    actorName: "Evidence [REDACTED]",
    criteriaRefs: [{ itemKey: secondKey, index: 2, currentItemKey: secondKey, status: "met", note: "MCP note [REDACTED]" }],
  });

  const rawPayload = {
    title: `Legacy title ${FIXTURE_SECRET}`, summary: `Legacy summary ${FIXTURE_SECRET}`,
    command: `legacy cmd ${FIXTURE_SECRET}`, commitSha,
    filesChanged: [`legacy ${FIXTURE_SECRET}.ts`],
    criteriaRefs: [{ itemKey: firstKey, index: 1, status: "met", note: `Legacy note ${FIXTURE_SECRET}` }],
    artifactIds: [], attachmentIds: [],
  };
  f.desk.store.db.prepare("UPDATE task_evidences SET payload_json = ?, actor_name = ? WHERE id = ?").run(
    JSON.stringify(rawPayload), `Legacy actor ${FIXTURE_SECRET}`, posted.evidence.id,
  );
  const legacyEvidence = {
    id: posted.evidence.id, title: "Legacy title [REDACTED]", summary: "Legacy summary [REDACTED]",
    command: "legacy cmd [REDACTED]", commitSha, filesChanged: ["legacy [REDACTED].ts"],
    stageName: "Stage [REDACTED]", actorName: "Legacy actor [REDACTED]",
    criteriaRefs: [{
      itemKey: firstKey, index: 1, currentItemKey: firstKey, status: "met", note: "Legacy note [REDACTED]",
    }],
  };
  const listed = await json<{ evidences: EvidenceFields[] }>(await f.agent(f.admin, "GET", evidencePath));
  expect(listed.evidences).toEqual(expect.arrayContaining([expect.objectContaining(legacyEvidence)]));
  expect(JSON.stringify(listed)).not.toContain(FIXTURE_SECRET);

  const humanAfter = await json<HumanEvidenceDetail>(await f.human("GET", task.path));
  expect(humanAfter.evidencePack.evidences).toEqual(expect.arrayContaining([expect.objectContaining(legacyEvidence)]));
  expect(humanAfter.acceptanceChecklist[0]).toMatchObject({ itemKey: firstKey, text: "Review [REDACTED]" });
  const restAfter = await json<EvidenceDetail>(await f.agent(f.admin, "GET", task.path));
  expect(restAfter.evidences).toEqual(expect.arrayContaining([expect.objectContaining(legacyEvidence)]));
  expect(restAfter.acceptanceChecklist[0]).toMatchObject({ itemKey: firstKey, text: "Review [REDACTED]" });

  const fullContext = await json<{
    evidences: EvidenceFields[];
    acceptanceChecklist: ChecklistFields[];
    task: { description: string; acceptanceCriteria: string };
    stages: Array<{ name: string; promptTemplate: string }>;
  }>(await f.agent(f.admin, "GET", `${task.path}/context?mode=full`));
  expect(fullContext.evidences).toEqual(expect.arrayContaining([expect.objectContaining(legacyEvidence)]));
  expect(fullContext.acceptanceChecklist).toEqual([
    expect.objectContaining({ itemKey: firstKey, text: "Review [REDACTED]" }),
    expect.objectContaining({ itemKey: secondKey, text: "Check [REDACTED]" }),
  ]);
  expect(fullContext.task).toMatchObject({
    description: "Description [REDACTED]", acceptanceCriteria: "Review [REDACTED]\nCheck [REDACTED]",
  });
  expect(fullContext.stages[0]).toMatchObject({
    name: "Stage [REDACTED]", promptTemplate: "Prompt [REDACTED]",
  });
  expect(JSON.stringify(fullContext)).not.toContain(FIXTURE_SECRET);

  const stageContext = await json<{
    task: { description: string; acceptanceCriteria: string };
    evidenceSummary: { total: number };
  }>(await f.agent(f.admin, "GET", `${task.path}/context?mode=stage`));
  expect(stageContext).toMatchObject({
    task: { description: "Description [REDACTED]", acceptanceCriteria: "Review [REDACTED]\nCheck [REDACTED]" },
    evidenceSummary: { total: 2 },
  });
  expect(JSON.stringify(stageContext)).not.toContain(FIXTURE_SECRET);

  const put = await json<{ acceptanceChecklist: ChecklistFields[] }>(await f.human(
    "PUT", `${task.path}/acceptance-checks/${encodeURIComponent(firstKey)}`, { checked: true, expectedRevision: revision },
  ));
  expect(put.acceptanceChecklist).toEqual([
    expect.objectContaining({ itemKey: firstKey, text: "Review [REDACTED]", checked: true }),
    expect.objectContaining({ itemKey: secondKey, text: "Check [REDACTED]", checked: false }),
  ]);

  expect(f.desk.store.tasks.getTask(task.id)).toMatchObject({
    description: rawDescription, acceptance_criteria: rawCriteria,
  });
  expect(f.desk.store.workflow.getTaskStage(task.stageId!)?.name).toBe(`Stage ${FIXTURE_SECRET}`);
  const rawRow = f.desk.store.db
    .prepare("SELECT task_stage_id, actor_name, payload_json FROM task_evidences WHERE id = ?")
    .get(posted.evidence.id) as { task_stage_id: string; actor_name: string; payload_json: string };
  expect(rawRow.task_stage_id).toBe(task.stageId);
  expect(rawRow.payload_json).toContain(FIXTURE_SECRET);
  expect(rawRow.actor_name).toBe(`Legacy actor ${FIXTURE_SECRET}`);
});

it("recalibrates or drops comment mentions after redaction and masks summaries, items, refs and notifications before truncation", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Comment mentions", stage: {} });
  const stageId = task.stageId!;
  const label = "@#1 Review";
  const prefix = `${FIXTURE_SECRET.repeat(4)} ${"x".repeat(80)} `;
  const body = `${prefix}${label}`;
  const mentions = [{ stageId, label, start: prefix.length, end: body.length }];
  expect(body.length).toBeGreaterThan(200);
  const redactedBody = body.split(FIXTURE_SECRET).join("[REDACTED]");
  expect(redactedBody.length).toBeLessThanOrEqual(200);
  const mentionStart = redactedBody.indexOf(label);
  const write = await json<{ comment: CommentDto }>(await f.human("POST", `${task.path}/comments`, {
    body, kind: "question", notifyStageIds: [stageId], mentions,
    items: [{ text: `Item ${FIXTURE_SECRET}`, kind: "question" }],
  }), 201);
  expect(write.comment).toMatchObject({
    body: redactedBody,
    summary: redactedBody,
    items: [{ id: "1", text: "Item [REDACTED]", kind: "question", status: "open" }],
    mentions: [{ stageId, label, start: mentionStart, end: redactedBody.length }],
    notifications: [{ stageId, stageName: "Review", status: "skipped", reason: "no_agent" }],
  });
  expect(JSON.stringify(write.comment)).not.toContain(FIXTURE_SECRET);
  const rawRow = f.desk.store.collaboration.getComment(write.comment.id)!;
  expect(rawRow.body).toBe(body);
  expect(JSON.parse(rawRow.mentions_json!) as Array<{ stageId: string; label: string; start: number; end: number }>).toEqual(mentions);
  expect(rawRow.items_json).toContain(FIXTURE_SECRET);

  const pageRest = await json<{ comments: CommentDto[]; total: number }>(await f.agent(f.admin, "GET", `${task.path}/comments`));
  const pageMcp = await f.mcp(f.admin, "get_task_comments", { taskId: task.id }) as { comments: CommentDto[]; total: number };
  for (const page of [pageRest, pageMcp]) {
    expect(page.total).toBe(1);
    expect(page.comments[0]).toMatchObject({
      id: write.comment.id, body: redactedBody, summary: redactedBody,
      truncated: false, bodyLength: redactedBody.length,
      mentions: [{ stageId, label, start: mentionStart, end: redactedBody.length }],
    });
    expect(JSON.stringify(page)).not.toContain(FIXTURE_SECRET);
  }
  const single = await json<{ comment: CommentDto & { truncated: boolean; bodyLength: number } }>(
    await f.agent(f.admin, "GET", `${task.path}/comments/${write.comment.id}`),
  );
  expect(await f.mcp(f.admin, "get_task_comments", { taskId: task.id, commentId: write.comment.id })).toEqual(single);
  expect(single.comment).toMatchObject({
    body: redactedBody, mentions: [{ stageId, label, start: mentionStart, end: redactedBody.length }],
    truncated: false, bodyLength: redactedBody.length,
  });
  const patched = (await json<{ comment: CommentDto }>(
    await f.human("PATCH", `${task.path}/comments/${write.comment.id}`, { status: "addressed" }),
  )).comment;
  expect(patched).toMatchObject({
    id: write.comment.id, status: "addressed", body: redactedBody,
    mentions: [{ stageId, label, start: mentionStart, end: redactedBody.length }],
  });

  const longBody = `${"a".repeat(180)} ${FIXTURE_SECRET} tail`;
  const longRedacted = longBody.split(FIXTURE_SECRET).join("[REDACTED]");
  expect(longRedacted.length).toBeLessThanOrEqual(200);
  const longComment = (await json<{ comment: CommentDto }>(
    await f.human("POST", `${task.path}/comments`, { body: longBody }), 201,
  )).comment;
  expect(longComment.summary).toBe(longRedacted);
  expect(longComment.summary).not.toContain("fake connection");

  const secretTask = await f.makeTask({ title: "Secret stage", stage: { name: `Review ${FIXTURE_SECRET}` } });
  const secretStageId = secretTask.stageId!;
  const secretLabel = `@#1 Review ${FIXTURE_SECRET}`;
  const secretBody = `Before ${secretLabel} after`;
  const dropped = (await json<{ comment: CommentDto }>(await f.human("POST", `${secretTask.path}/comments`, {
    body: secretBody, kind: "question", notifyStageIds: [secretStageId],
    mentions: [{ stageId: secretStageId, label: secretLabel, start: 7, end: 7 + secretLabel.length }],
  }), 201)).comment;
  expect(dropped).toMatchObject({
    body: "Before @#1 Review [REDACTED] after",
    notifications: [{ stageId: secretStageId, stageName: "Review [REDACTED]", status: "skipped", reason: "no_agent" }],
  });
  expect(dropped).not.toHaveProperty("mentions");
  expect(JSON.stringify(dropped)).not.toContain(FIXTURE_SECRET);

  const criterionText = `${"c".repeat(114)} ${FIXTURE_SECRET}`;
  const refTask = await f.makeTask({ title: "Ref task", acceptanceCriteria: criterionText });
  const refDetail = await json<{ acceptanceChecklist: Array<{ itemKey: string; text: string }> }>(
    await f.human("GET", refTask.path),
  );
  const criterion = refDetail.acceptanceChecklist[0]!;
  const redactedRefLabel = `#1 ${criterionText}`.split(FIXTURE_SECRET).join("[REDACTED]");
  const expectedRefLabel = redactedRefLabel.length > 120 ? `${redactedRefLabel.slice(0, 119)}…` : redactedRefLabel;
  const refComment = (await json<{ comment: CommentDto }>(await f.human("POST", `${refTask.path}/comments`, {
    body: "See criterion", kind: "question", refs: [{ kind: "criterion", id: criterion.itemKey }],
  }), 201)).comment;
  expect(refComment.refs).toEqual([{ kind: "criterion", id: criterion.itemKey, label: expectedRefLabel }]);
  const legacyLabel = `${"l".repeat(69)} ${FIXTURE_SECRET}`;
  const legacyNote = `${"n".repeat(109)} ${FIXTURE_SECRET}`;
  const refs = JSON.stringify([{ kind: "criterion", id: criterion.itemKey, label: legacyLabel }]);
  const annotations = JSON.stringify([{
    id: "anno_legacy", attachmentId: "att_legacy", x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: legacyNote,
  }]);
  f.desk.store.db.prepare("UPDATE comments SET refs_json = ?, annotations_json = ? WHERE id = ?").run(refs, annotations, refComment.id);
  const refContext = await json<{
    commentContext: { openFollowUps: Array<{ id: string; refs?: Array<{ label: string }>; annotations?: Array<{ note: string }> }> };
  }>(await f.agent(f.admin, "GET", `${refTask.path}/context?mode=stage`));
  const refEntry = refContext.commentContext.openFollowUps.find((entry) => entry.id === refComment.id);
  expect(refEntry?.refs?.[0]?.label).toBe(`${"l".repeat(69)} [REDACTED]`);
  expect(refEntry?.annotations?.[0]?.note).toBe(`${"n".repeat(109)} [REDACTED]`);
  expect(f.desk.store.collaboration.getComment(refComment.id)).toMatchObject({ refs_json: refs, annotations_json: annotations });

  const { secret: commenter } = await json<{ secret: string }>(await f.human("POST", "/tokens", {
    name: `Comment ${FIXTURE_SECRET}`,
  }), 201);
  const agentComment = (await json<{ comment: CommentDto }>(
    await f.agent(commenter, "POST", `${task.path}/comments`, { body: `Agent ${FIXTURE_SECRET}` }), 201,
  )).comment;
  expect(agentComment).toMatchObject({
    body: "Agent [REDACTED]", summary: "Agent [REDACTED]", actorName: "Comment [REDACTED]",
  });
  expect(f.desk.store.collaboration.getComment(agentComment.id)?.actor_name).toBe(`Comment ${FIXTURE_SECRET}`);
});

it("masks resolver names while preserving the comment and item resolution references", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Resolution history" });
  const { comment: target } = await json<{ comment: CommentDto }>(await f.human("POST", `${task.path}/comments`, {
    kind: "question", body: "Does this work?", items: [{ kind: "question", text: "Did it pass?" }],
  }), 201);
  const resolverName = `Resolver ${FIXTURE_SECRET}`;
  const { secret: resolver } = await json<{ secret: string }>(await f.human("POST", "/tokens", { name: resolverName }), 201);
  const { comment: answer } = await json<{ comment: CommentDto }>(await f.agent(resolver, "POST", `${task.path}/comments`, {
    body: "Yes", resolves: [target.id, { commentId: target.id, itemId: target.items[0]!.id }],
  }), 201);
  const reads = [
    (await json<{ comments: CommentDto[] }>(await f.human("GET", task.path))).comments.find((comment) => comment.id === target.id),
    (await json<{ comment: CommentDto }>(await f.agent(f.admin, "GET", `${task.path}/comments/${target.id}`))).comment,
    (await f.mcp(f.admin, "get_task_comments", { taskId: task.id, commentId: target.id }) as { comment: CommentDto }).comment,
  ];
  for (const comment of reads) expect(comment).toMatchObject({
    status: "addressed", resolvedBy: "Resolver [REDACTED]", resolvedByCommentId: answer.id, resolvedAt: answer.createdAt,
    items: [{ id: target.items[0]!.id, status: "addressed", resolvedBy: "Resolver [REDACTED]", resolvedByCommentId: answer.id, resolvedAt: answer.createdAt }],
  });
  const row = f.desk.store.collaboration.getComment(target.id)!;
  expect(row.resolved_by).toBe(resolverName);
  expect(JSON.parse(row.items_json!)).toMatchObject([{ resolvedBy: resolverName }]);
});

it("redacts the full review-brief field matrix and decision receipts while keeping stored raw snapshots and idempotency semantics", async () => {
  const f = await fixture();
  await json(await f.human("PATCH", "/profile", { name: "Owner" }));
  const task = await f.makeTask({ title: "Brief matrix", stage: { name: `Stage ${FIXTURE_SECRET}` }, start: true });
  const { secret: author } = await json<{ secret: string }>(await f.human("POST", "/tokens", {
    name: `Author ${FIXTURE_SECRET}`,
  }), 201);
  const { secret: decider } = await json<{ secret: string }>(await f.human("POST", "/tokens", {
    name: `Decider ${FIXTURE_SECRET}`,
  }), 201);
  f.desk.store.connections.updateConnection(f.connectionId, {
    name: `Host ${FIXTURE_SECRET}`, updated_at: "2026-02-05T00:00:00.000Z",
  });
  const submitted = await f.mcp(author, "submit_review_brief", {
    taskId: task.id,
    title: `Title ${FIXTURE_SECRET}`,
    bottomLine: `Bottom ${FIXTURE_SECRET}`,
    approvalEffect: "continue_stage",
    sections: [{
      id: "s1", heading: `Heading ${FIXTURE_SECRET}`, body: `Body ${FIXTURE_SECRET}`, summary: `Summary ${FIXTURE_SECRET}`,
    }],
    decisions: [{
      id: "d1", prompt: `Prompt ${FIXTURE_SECRET}`, context: `Context ${FIXTURE_SECRET}`,
      options: [
        {
          id: "o1", label: `Label ${FIXTURE_SECRET}`, description: `Desc ${FIXTURE_SECRET}`,
          pros: [`Pro ${FIXTURE_SECRET}`], cons: [`Con ${FIXTURE_SECRET}`],
        },
        { id: "o2", label: "Other", pros: [], cons: [] },
      ],
    }],
    changeSummary: `Change ${FIXTURE_SECRET}`,
  }) as { brief: ReviewBriefDetailDto; guidance: string };
  const briefId = submitted.brief.id;
  const briefPath = `${task.path}/briefs/${briefId}`;

  type BriefSummary = {
    id: string; title: string; bottomLine: string; stageName: string | null; latestRev: number; status: string;
  };
  type BriefList = { briefs: BriefSummary[]; activeBrief: ReviewBriefDetailDto | null };
  type BriefDetailEnvelope = { brief: ReviewBriefDetailDto };
  type Receipt = { status: string; reason?: string; hostName?: string | null };
  type DecideResponse = {
    brief: ReviewBriefDetailDto; task: unknown; commentId: string | null;
    createdAnnotations: ReviewBriefDetailDto["annotations"];
    continuation?: Receipt; notification?: Receipt;
  };
  const expectRedactedBrief = (brief: ReviewBriefDetailDto) => {
    expect(brief).toMatchObject({
      id: briefId,
      title: "Title [REDACTED]",
      bottomLine: "Bottom [REDACTED]",
      stageName: "Stage [REDACTED]",
      revision: {
        title: "Title [REDACTED]",
        bottomLine: "Bottom [REDACTED]",
        sections: [{
          id: "s1", heading: "Heading [REDACTED]", body: "Body [REDACTED]", summary: "Summary [REDACTED]",
        }],
        decisions: [{
          id: "d1", prompt: "Prompt [REDACTED]", context: "Context [REDACTED]",
          options: [
            {
              id: "o1", label: "Label [REDACTED]", description: "Desc [REDACTED]",
              pros: ["Pro [REDACTED]"], cons: ["Con [REDACTED]"],
            },
            { id: "o2", label: "Other", pros: [], cons: [] },
          ],
        }],
        changeSummary: "Change [REDACTED]",
        actorName: "Author [REDACTED]",
      },
      revisions: [expect.objectContaining({
        rev: 1, changeSummary: "Change [REDACTED]", actorName: "Author [REDACTED]",
      })],
    });
    expect(JSON.stringify(brief)).not.toContain(FIXTURE_SECRET);
  };

  expectRedactedBrief(submitted.brief);
  const rawRevision = f.desk.store.reviewBriefs.getRevision(briefId, 1)!;
  expect(rawRevision.title).toBe(`Title ${FIXTURE_SECRET}`);
  expect(rawRevision.sections_json).toContain(FIXTURE_SECRET);
  expect(rawRevision.decisions_json).toContain(FIXTURE_SECRET);
  expect(rawRevision.change_summary).toBe(`Change ${FIXTURE_SECRET}`);
  expect(rawRevision.actor_name).toBe(`Author ${FIXTURE_SECRET}`);

  const humanList = await json<BriefList>(await f.human("GET", `${task.path}/briefs`));
  const restList = await json<BriefList>(await f.agent(f.admin, "GET", `${task.path}/briefs`));
  for (const list of [humanList, restList]) {
    expect(list.briefs).toEqual([expect.objectContaining({
      id: briefId, title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]",
      stageName: "Stage [REDACTED]", latestRev: 1, status: "pending_review",
    })]);
    expect(list.activeBrief).not.toBeNull();
    expectRedactedBrief(list.activeBrief!);
  }
  const humanDetail = await json<BriefList>(await f.human("GET", task.path));
  const restDetail = await json<BriefList>(await f.agent(f.admin, "GET", task.path));
  for (const detail of [humanDetail, restDetail]) {
    expect(detail.briefs).toEqual([expect.objectContaining({
      id: briefId, title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]", stageName: "Stage [REDACTED]",
    })]);
    expect(detail.activeBrief).not.toBeNull();
    expectRedactedBrief(detail.activeBrief!);
  }
  expectRedactedBrief((await json<BriefDetailEnvelope>(await f.human("GET", briefPath))).brief);
  const mcpBrief = await f.mcp(f.admin, "get_review_brief", { taskId: task.id, briefId }) as BriefDetailEnvelope;
  expectRedactedBrief(mcpBrief.brief);

  const t0 = f.desk.store.tasks.getTask(task.id)!;
  const askBody = {
    action: "ask",
    expectedStageId: t0.current_stage_id, expectedRunId: t0.current_run_id,
    expectedRev: 1, expectedStatus: "pending_review", idempotencyKey: "ask-matrix", notifyCurrentRun: true,
    annotations: [{
      anchorType: "excerpt", sectionId: "s1", quote: `Quote ${FIXTURE_SECRET}`, body: `Ask body ${FIXTURE_SECRET}`,
    }],
    note: `Ask note ${FIXTURE_SECRET}`,
  };
  const ask = await json<DecideResponse>(await f.human("POST", `${briefPath}/decide`, askBody));
  expect(ask.brief).toMatchObject({
    status: "pending_review", title: "Title [REDACTED]", revision: { title: "Title [REDACTED]" },
  });
  expect(ask.createdAnnotations).toHaveLength(2);
  expect(ask.createdAnnotations[0]).toMatchObject({
    anchorType: "excerpt", sectionId: "s1", sectionHeading: "Heading [REDACTED]",
    quote: "Quote [REDACTED]", body: "Ask body [REDACTED]", actorName: "Owner",
    status: "open", submittedMode: "ask", submittedCommentId: ask.commentId,
  });
  expect(ask.createdAnnotations[1]).toMatchObject({
    anchorType: "section", sectionId: null, sectionHeading: "", quote: "",
    body: "Ask note [REDACTED]", actorName: "Owner", status: "open", submittedMode: "ask",
  });
  expect(ask.notification).toMatchObject({ status: "dispatched", hostName: "Host [REDACTED]" });
  expect(JSON.stringify(ask)).not.toContain(FIXTURE_SECRET);
  const savedAsk = f.desk.store.reviewBriefs.getOp(briefId, "ask-matrix")!;
  expect(savedAsk.response_json).toContain(FIXTURE_SECRET);
  expect(JSON.parse(savedAsk.response_json)).toMatchObject({
    notification: { hostName: `Host ${FIXTURE_SECRET}` },
  });
  const askReplay = await json<DecideResponse>(await f.human("POST", `${briefPath}/decide`, askBody));
  expect(askReplay).toEqual(expect.objectContaining({
    brief: ask.brief, commentId: ask.commentId,
    createdAnnotations: ask.createdAnnotations, notification: ask.notification,
  }));
  expect(f.desk.store.reviewBriefs.getOp(briefId, "ask-matrix")).toEqual(savedAsk);
  await error(await f.human("POST", `${briefPath}/decide`, { ...askBody, note: "Changed note" }), 409, "idempotency_conflict");
  expect(f.desk.store.reviewBriefs.getOp(briefId, "ask-matrix")).toEqual(savedAsk);

  const ann1 = ask.createdAnnotations[0]!;
  const ann2 = ask.createdAnnotations[1]!;
  const patchedRest = await json<{
    annotation: ReviewBriefDetailDto["annotations"][number]; brief: ReviewBriefDetailDto;
  }>(await f.agent(decider, "PATCH", `${task.path}/briefs/${briefId}/annotations/${ann1.id}`, { status: "addressed" }));
  expect(patchedRest.annotation).toMatchObject({
    id: ann1.id, status: "addressed", addressedBy: "Decider [REDACTED]",
    sectionHeading: "Heading [REDACTED]", quote: "Quote [REDACTED]", body: "Ask body [REDACTED]", actorName: "Owner",
  });
  expect(patchedRest.brief).toMatchObject({
    id: briefId, title: "Title [REDACTED]",
    annotations: expect.arrayContaining([expect.objectContaining({
      id: ann1.id, status: "addressed", addressedBy: "Decider [REDACTED]",
    })]),
  });
  expect(JSON.stringify(patchedRest)).not.toContain(FIXTURE_SECRET);
  const patchedHuman = await json<{
    annotation: ReviewBriefDetailDto["annotations"][number]; brief: ReviewBriefDetailDto;
  }>(await f.human("PATCH", `${task.path}/briefs/${briefId}/annotations/${ann2.id}`, { status: "addressed" }));
  expect(patchedHuman.annotation).toMatchObject({
    id: ann2.id, status: "addressed", addressedBy: "Owner", body: "Ask note [REDACTED]",
  });
  expect(JSON.stringify(patchedHuman)).not.toContain(FIXTURE_SECRET);

  const approveBody = {
    action: "approve",
    expectedStageId: t0.current_stage_id, expectedRunId: t0.current_run_id,
    expectedRev: 1, expectedStatus: "pending_review", idempotencyKey: "approve-matrix",
    choices: [{ decisionId: "d1", optionId: "o1", note: `Choice ${FIXTURE_SECRET}` }],
    note: `Outcome ${FIXTURE_SECRET}`,
  };
  const approved = await json<DecideResponse>(await f.agent(decider, "POST", `${briefPath}/decide`, approveBody));
  expect(approved.brief).toMatchObject({
    id: briefId, status: "approved", title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]",
    revision: {
      title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]",
      outcomeNote: "Outcome [REDACTED]", outcomeBy: "Decider [REDACTED]",
      choices: [{
        decisionId: "d1", optionId: "o1", note: "Choice [REDACTED]", chosenBy: "Decider [REDACTED]",
        actorType: "agent",
      }],
      sections: [{ heading: "Heading [REDACTED]", body: "Body [REDACTED]", summary: "Summary [REDACTED]" }],
      decisions: [{ prompt: "Prompt [REDACTED]", context: "Context [REDACTED]" }],
    },
    revisions: expect.arrayContaining([expect.objectContaining({
      rev: 1, outcomeBy: "Decider [REDACTED]", actorName: "Author [REDACTED]", changeSummary: "Change [REDACTED]",
    })]),
    annotations: expect.arrayContaining([expect.objectContaining({
      id: ann1.id, status: "addressed", addressedBy: "Decider [REDACTED]",
    })]),
  });
  expect(approved.continuation).toMatchObject({ status: "dispatched", hostName: "Host [REDACTED]" });
  expect(approved.createdAnnotations).toEqual([]);
  expect(JSON.stringify(approved)).not.toContain(FIXTURE_SECRET);

  const rawRev = f.desk.store.reviewBriefs.getRevision(briefId, 1)!;
  expect(rawRev.outcome_note).toBe(`Outcome ${FIXTURE_SECRET}`);
  expect(rawRev.outcome_by).toBe(`Decider ${FIXTURE_SECRET}`);
  expect(rawRev.title).toBe(`Title ${FIXTURE_SECRET}`);
  const rawChoice = f.desk.store.reviewBriefs.listDecisions(briefId, 1)[0]!;
  expect(rawChoice).toMatchObject({ note: `Choice ${FIXTURE_SECRET}`, chosen_by: `Decider ${FIXTURE_SECRET}` });
  const savedApprove = f.desk.store.reviewBriefs.getOp(briefId, "approve-matrix")!;
  expect(savedApprove.response_json).toContain(FIXTURE_SECRET);
  expect(savedApprove.payload_hash).toMatch(/^[a-f0-9]{64}$/);
  const beforeComments = f.desk.store.collaboration.listComments(task.id).map(({ id }) => id);
  const activitiesBefore = f.desk.store.collaboration.listActivity(task.id).length;
  const approveReplay = await json<DecideResponse>(await f.agent(decider, "POST", `${briefPath}/decide`, approveBody));
  expect(approveReplay).toEqual(expect.objectContaining({
    brief: approved.brief, commentId: approved.commentId,
    createdAnnotations: [], continuation: approved.continuation,
  }));
  expect(f.desk.store.reviewBriefs.getOp(briefId, "approve-matrix")).toEqual(savedApprove);
  expect(f.desk.store.collaboration.listComments(task.id).map(({ id }) => id)).toEqual(beforeComments);
  expect(f.desk.store.collaboration.listActivity(task.id).length).toBe(activitiesBefore);
  await error(
    await f.agent(decider, "POST", `${briefPath}/decide`, { ...approveBody, note: "Different outcome" }),
    409, "idempotency_conflict",
  );
  expect(f.desk.store.reviewBriefs.getOp(briefId, "approve-matrix")).toEqual(savedApprove);

  const afterMcp = await f.mcp(f.admin, "get_review_brief", { taskId: task.id, briefId }) as BriefDetailEnvelope;
  expect(afterMcp.brief).toMatchObject({
    id: briefId, status: "approved",
    revision: {
      outcomeNote: "Outcome [REDACTED]", outcomeBy: "Decider [REDACTED]",
      choices: [{ note: "Choice [REDACTED]", chosenBy: "Decider [REDACTED]" }],
    },
  });
  expect(JSON.stringify(afterMcp)).not.toContain(FIXTURE_SECRET);
  const afterHuman = await json<BriefDetailEnvelope>(await f.human("GET", briefPath));
  expect(afterHuman.brief).toMatchObject({
    id: briefId, status: "approved", revision: { outcomeNote: "Outcome [REDACTED]" },
  });
  expect(JSON.stringify(afterHuman)).not.toContain(FIXTURE_SECRET);
});

it("applies a rotated secret snapshot to replayed stored brief decisions without changing the raw snapshot or payload hash", async () => {
  const f = await fixture();
  const rotatedSecret = "rotated connection credential 4411";
  const task = await f.makeTask({
    title: "Rotation brief", stage: { name: `Stage ${rotatedSecret}` }, start: true,
  });
  f.desk.store.connections.updateConnection(f.connectionId, {
    name: `Host ${rotatedSecret}`, updated_at: "2026-02-06T00:00:00.000Z",
  });
  const briefPath = `${task.path}/briefs`;
  const input = {
    title: `Title ${rotatedSecret}`, bottomLine: `Bottom ${rotatedSecret}`, approvalEffect: "continue_stage",
    sections: [{
      id: "s1", heading: `Heading ${rotatedSecret}`, body: `Body ${rotatedSecret}`, summary: `Summary ${rotatedSecret}`,
    }],
    decisions: [{
      id: "d1", prompt: `Prompt ${rotatedSecret}`, context: `Context ${rotatedSecret}`,
      options: [
        {
          id: "o1", label: `Label ${rotatedSecret}`, description: `Desc ${rotatedSecret}`,
          pros: [`Pro ${rotatedSecret}`], cons: [`Con ${rotatedSecret}`],
        },
        { id: "o2", label: "Other", pros: [], cons: [] },
      ],
    }],
    changeSummary: `Change ${rotatedSecret}`,
  };
  const { brief } = await json<{ brief: ReviewBriefDetailDto }>(
    await f.agent(task.runToken!, "POST", briefPath, input), 201,
  );
  expect(brief.title).toBe(`Title ${rotatedSecret}`);
  expect(brief.revision.title).toBe(`Title ${rotatedSecret}`);
  expect(brief.revision.sections[0]!.body).toBe(`Body ${rotatedSecret}`);

  const t0 = f.desk.store.tasks.getTask(task.id)!;
  const decideBody = {
    action: "ask",
    expectedStageId: t0.current_stage_id, expectedRunId: t0.current_run_id,
    expectedRev: 1, expectedStatus: "pending_review", idempotencyKey: "rotation-ask", notifyCurrentRun: true,
    annotations: [{
      anchorType: "excerpt", sectionId: "s1", quote: `Quote ${rotatedSecret}`, body: `Ask ${rotatedSecret}`,
    }],
    note: `Note ${rotatedSecret}`,
  };
  type Receipt = { status: string; reason?: string; hostName?: string | null };
  type DecideResponse = {
    brief: ReviewBriefDetailDto; commentId: string | null;
    createdAnnotations: ReviewBriefDetailDto["annotations"];
    continuation?: Receipt; notification?: Receipt;
  };
  const fresh = await json<DecideResponse>(await f.human("POST", `${briefPath}/${brief.id}/decide`, decideBody));
  expect(fresh.brief.revision.sections[0]!.body).toBe(`Body ${rotatedSecret}`);
  expect(fresh.createdAnnotations[0]).toMatchObject({
    sectionHeading: `Heading ${rotatedSecret}`, quote: `Quote ${rotatedSecret}`, body: `Ask ${rotatedSecret}`,
  });
  expect(fresh.notification).toMatchObject({ status: "dispatched", hostName: `Host ${rotatedSecret}` });
  const saved = f.desk.store.reviewBriefs.getOp(brief.id, "rotation-ask")!;
  expect(saved.payload_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(saved.response_json).toContain(rotatedSecret);
  const rawRevisionBefore = f.desk.store.reviewBriefs.getRevision(brief.id, 1)!;
  expect(rawRevisionBefore.title).toBe(`Title ${rotatedSecret}`);
  const activitiesBefore = f.desk.store.collaboration.listActivity(task.id).length;

  f.desk.secrets.set(f.connectionId, rotatedSecret);
  const replay = await json<DecideResponse>(await f.human("POST", `${briefPath}/${brief.id}/decide`, decideBody));
  expect(replay.brief).toMatchObject({
    id: brief.id, title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]", stageName: "Stage [REDACTED]",
    revision: {
      title: "Title [REDACTED]", bottomLine: "Bottom [REDACTED]",
      sections: [{
        id: "s1", heading: "Heading [REDACTED]", body: "Body [REDACTED]", summary: "Summary [REDACTED]",
      }],
      decisions: [{
        id: "d1", prompt: "Prompt [REDACTED]", context: "Context [REDACTED]",
        options: [
          {
            id: "o1", label: "Label [REDACTED]", description: "Desc [REDACTED]",
            pros: ["Pro [REDACTED]"], cons: ["Con [REDACTED]"],
          },
          { id: "o2", label: "Other", pros: [], cons: [] },
        ],
      }],
      changeSummary: "Change [REDACTED]",
    },
    revisions: expect.arrayContaining([expect.objectContaining({
      rev: 1, changeSummary: "Change [REDACTED]",
    })]),
  });
  expect(replay.createdAnnotations[0]).toMatchObject({
    sectionHeading: "Heading [REDACTED]", quote: "Quote [REDACTED]", body: "Ask [REDACTED]",
  });
  expect(replay.createdAnnotations[1]).toMatchObject({ body: "Note [REDACTED]" });
  expect(replay.notification).toMatchObject({ status: "dispatched", hostName: "Host [REDACTED]" });
  expect(JSON.stringify(replay)).not.toContain(rotatedSecret);
  expect(f.desk.store.reviewBriefs.getOp(brief.id, "rotation-ask")).toEqual(saved);
  expect(f.desk.store.reviewBriefs.getRevision(brief.id, 1)).toEqual(rawRevisionBefore);
  expect(f.desk.store.collaboration.listActivity(task.id).length).toBe(activitiesBefore);
  await error(
    await f.human("POST", `${briefPath}/${brief.id}/decide`, { ...decideBody, note: "Different note" }),
    409, "idempotency_conflict",
  );
  expect(f.desk.store.reviewBriefs.getOp(brief.id, "rotation-ask")).toEqual(saved);
  expect(f.desk.store.collaboration.listActivity(task.id).length).toBe(activitiesBefore);
  const detail = await json<{ brief: ReviewBriefDetailDto }>(await f.human("GET", `${briefPath}/${brief.id}`));
  expect(JSON.stringify(detail)).not.toContain(rotatedSecret);
  expect(detail.brief).toMatchObject({
    title: "Title [REDACTED]", revision: { sections: [{ body: "Body [REDACTED]" }] },
  });
});

it("redacts inbox items, bilingual details and the 300-unit inbox.entered payload before truncation", async () => {
  const f = await fixture();
  const rawError = `${"e".repeat(270)} ${FIXTURE_SECRET} tail`;
  const at = "2026-02-07T00:00:00.000Z";
  const task = await f.makeTask({
    title: `Inbox task ${FIXTURE_SECRET}`,
    stage: { name: `Stage ${FIXTURE_SECRET}`, promptTemplate: `Prompt ${FIXTURE_SECRET}` },
  });
  const dependent = await f.makeTask({ title: `Dependent ${FIXTURE_SECRET}` });
  const runId = "run_inbox_cutoff";
  f.desk.store.db.prepare(
    "INSERT INTO stage_runs (id, task_id, task_stage_id, kind, status, attempt, started_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
  ).run(runId, task.id, task.stageId!, "agent", "awaiting_delivery", at, at);
  f.desk.store.runs.updateStageRun(runId, {
    error: rawError, paseo_agent_title: `Agent ${FIXTURE_SECRET}`, updated_at: at,
  });
  f.desk.store.tasks.updateTask(task.id, {
    status: "in_progress", workflow_state: "awaiting_delivery",
    current_run_id: runId, current_stage_id: task.stageId!, updated_at: at,
  });
  f.desk.store.tasks.insertTaskLink({
    id: "lnk_inbox_dep", source_task_id: task.id, target_task_id: dependent.id,
    relation: "blocks", unlock_stage_id: task.stageId!, created_by: "Owner", created_at: at,
  });
  f.desk.store.reconcileInbox([task.id], { now: at });

  const events = f.desk.store.workflow.listTaskEvents({
    taskId: task.id, types: ["inbox.entered"], afterSeq: 0, limit: 20,
  }).events;
  expect(events).toHaveLength(1);
  const payload = events[0]!.payload as {
    reason?: string; stageName?: string | null;
    waitingActor?: { kind?: string; label?: string | null }; detail?: string;
  };
  expect(payload).toMatchObject({
    reason: "execution_error", stageName: "Stage [REDACTED]",
    waitingActor: { kind: "stage_agent", label: "Agent [REDACTED]" },
  });
  expect(payload.detail).toContain("[REDACTED]");
  expect(payload.detail).not.toContain("fake");
  expect((payload.detail ?? "").length).toBeLessThanOrEqual(300);
  expect(JSON.stringify(payload)).not.toContain(FIXTURE_SECRET);

  const { brief } = await json<{ brief: ReviewBriefDetailDto }>(await f.agent(f.admin, "POST", `${task.path}/briefs`, {
    title: `Brief ${FIXTURE_SECRET}`, bottomLine: `Bottom ${FIXTURE_SECRET}`, approvalEffect: "continue_stage",
    sections: [{ id: "s1", heading: "H", body: "B" }],
  }), 201);
  expect(brief.bottomLine).toBe("Bottom [REDACTED]");

  type InboxItem = {
    taskId: string; title: string; reason: string; detail: string;
    detailByLanguage?: { "zh-CN": string; en: string };
    stageName: string | null;
    briefSummary?: { id: string; stageName: string | null; title: string; bottomLine: string; status: string } | null;
    blockedDependentsCount: number;
    blockedDependents: Array<{ taskId: string; title: string; unlockStageName: string | null }>;
    waitingActor: { kind: string; label: string | null };
  };
  const humanInbox = await json<{ items: InboxItem[] }>(await f.human("GET", "/inbox", undefined, { "x-folio-language": "zh-CN" }));
  const restInbox = await json<{ items: InboxItem[] }>(await f.agent(f.admin, "GET", "/inbox"));
  const mcpInbox = await f.mcp(f.admin, "get_inbox", {}) as { items: InboxItem[] };
  const humanItem = humanInbox.items.find((item) => item.taskId === task.id)!;
  expect(humanItem).toMatchObject({
    title: "Inbox task [REDACTED]",
    reason: "execution_error",
    stageName: "Stage [REDACTED]",
    waitingActor: { kind: "stage_agent", label: "Agent [REDACTED]" },
    blockedDependentsCount: 1,
    blockedDependents: [{
      taskId: dependent.id, title: "Dependent [REDACTED]", unlockStageName: "Stage [REDACTED]",
    }],
    briefSummary: {
      id: brief.id, stageName: "Stage [REDACTED]", title: "Brief [REDACTED]",
      bottomLine: "Bottom [REDACTED]", status: "pending_review",
    },
  });
  expect(humanItem.detail).toContain("[REDACTED]");
  expect(humanItem.detail).not.toContain("fake");
  expect(humanItem.detailByLanguage?.["zh-CN"]).toBe(humanItem.detail);
  expect(humanItem.detailByLanguage?.en).toContain("[REDACTED]");
  expect(humanItem.detailByLanguage?.en).not.toContain("fake");
  for (const inbox of [restInbox, mcpInbox]) {
    const item = inbox.items.find((entry) => entry.taskId === task.id)!;
    expect(item).toMatchObject({
      title: "Inbox task [REDACTED]", reason: "execution_error",
      stageName: "Stage [REDACTED]", waitingActor: { kind: "stage_agent", label: "Agent [REDACTED]" },
      blockedDependents: [{
        taskId: dependent.id, title: "Dependent [REDACTED]", unlockStageName: "Stage [REDACTED]",
      }],
      briefSummary: {
        id: brief.id, stageName: "Stage [REDACTED]", title: "Brief [REDACTED]", bottomLine: "Bottom [REDACTED]",
      },
    });
    expect(item.detail).toContain("[REDACTED]");
    expect(item.detail).not.toContain("fake");
    expect(JSON.stringify(item)).not.toContain(FIXTURE_SECRET);
  }

  f.desk.store.runs.updateStageRun(runId, {
    status: "running", paseo_unreachable_at: at,
    paseo_unreachable_reason: `与 Paseo 通信中断：连接超时。${FIXTURE_SECRET}`, updated_at: at,
  });
  f.desk.store.tasks.updateTask(task.id, { workflow_state: "running", updated_at: at });
  const outage = await json<{ items: InboxItem[] }>(await f.human("GET", "/inbox", undefined, { "x-folio-language": "zh-CN" }));
  const outageItem = outage.items.find((item) => item.taskId === task.id)!;
  expect(outageItem).toMatchObject({
    reason: "paseo_unreachable", stageName: "Stage [REDACTED]",
    waitingActor: { kind: "stage_agent", label: "Agent [REDACTED]" },
  });
  expect(outageItem.detail).toContain("[REDACTED]");
  expect(outageItem.detail).not.toContain("fake");
  expect(outageItem.detailByLanguage?.en).toContain("[REDACTED]");
  expect(outageItem.detailByLanguage?.en).not.toContain("fake");
  expect(JSON.stringify(outageItem)).not.toContain(FIXTURE_SECRET);
});

it("redacts dispatch failure and turn-result text before the 500- and 100000-unit clamps without changing dispatch semantics", async () => {
  const f = await fixture();
  const task = await f.makeTask({ title: "Dispatch cutoffs" });
  const dispatchAgent = {
    id: "agt_dispatch_cutoff",
    title: `Agent ${FIXTURE_SECRET}`,
    provider: "codex",
    model: "gpt",
    cwd: "/repo",
    status: "idle" as const,
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: null,
    updatedAt: "2026-02-08T00:00:00.000Z",
    background: false,
    workspaceId: "workspace_1",
  };
  f.desk.session.agents = [dispatchAgent];
  await f.desk.bridge.watch(f.connectionId);
  f.desk.store.tasks.insertAssociation({
    id: "asc_dispatch_cutoff", task_id: task.id, connection_id: f.connectionId, agent_id: dispatchAgent.id,
    agent_title: dispatchAgent.title, created_at: "2026-02-08T00:00:00.000Z",
  });

  const rawSend = `${"x".repeat(480)} ${FIXTURE_SECRET} tail`;
  f.desk.session.failSend = new Error(rawSend);
  const failedRes = await f.human("POST", `${task.path}/dispatch`, {
    connectionId: f.connectionId, agentId: dispatchAgent.id, idempotencyKey: "dispatch-cutoff-500",
  });
  expect(failedRes.status).toBe(502);
  const failedBody = await failedRes.json() as { error: { code: string } };
  expect(failedBody.error.code).toBe("send_failed");
  expect(JSON.stringify(failedBody)).toContain("[REDACTED]");
  expect(JSON.stringify(failedBody)).not.toContain("fake");
  const expected500 = `${"x".repeat(480)} [REDACTED] tail`;
  const failedRow = f.desk.store.tasks.getDispatchByKey("dispatch-cutoff-500")!;
  expect(failedRow.error).toBe(expected500);
  expect(failedRow.error!.length).toBeLessThanOrEqual(500);
  expect(f.desk.store.collaboration.listActivity(task.id).some((row) =>
    row.kind === "dispatch" && row.body.includes("[REDACTED]") && !row.body.includes("fake"))).toBe(true);

  f.desk.session.failSend = null;
  const rawLast = `${"l".repeat(99_980)} ${FIXTURE_SECRET} tail`;
  const rawResultError = `${"r".repeat(400)} ${FIXTURE_SECRET} end`;
  const running = await json<{ dispatch: { id: string; state: string } }>(await f.human("POST", `${task.path}/dispatch`, {
    connectionId: f.connectionId, agentId: dispatchAgent.id, idempotencyKey: "dispatch-cutoff-100000",
  }));
  expect(running.dispatch.state).toBe("running");
  f.desk.session.releaseWait({ status: "error", error: rawResultError, lastMessage: rawLast });
  await f.desk.bridge.drain();
  const completed = f.desk.store.tasks.getDispatch(running.dispatch.id)!;
  expect(completed.state).toBe("error");
  expect(completed.error).toBe(`${"r".repeat(400)} [REDACTED] end`);
  expect(completed.last_message).toBe(`${"l".repeat(99_980)} [REDACTED] tail`);
  expect(completed.last_message!.length).toBeLessThanOrEqual(100_000);
  const errorActivity = f.desk.store.collaboration.listActivity(task.id)
    .find((row) => row.kind === "dispatch" && row.body.includes("代理回合失败"));
  expect(errorActivity?.body).toContain(rawResultError);
  const humanDetail = await json<{
    dispatches: Array<{ id: string; lastMessage: string | null; error: string | null }>;
    activity: Array<{ id: string; body: string }>;
  }>(await f.human("GET", task.path));
  expect(humanDetail.dispatches.find((row) => row.id === running.dispatch.id)).toMatchObject({
    lastMessage: `${"l".repeat(99_980)} [REDACTED] tail`,
    error: `${"r".repeat(400)} [REDACTED] end`,
  });
  const visibleActivity = humanDetail.activity.find((entry) => entry.id === errorActivity?.id);
  expect(visibleActivity?.body).toContain(`${"r".repeat(400)} [REDACTED] end`);
  expect(visibleActivity?.body).not.toContain(FIXTURE_SECRET);

  const rawUnknown = `${"u".repeat(480)} ${FIXTURE_SECRET} tail`;
  f.desk.session.waitForFinish = async () => {
    throw Object.assign(new Error(rawUnknown), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
  };
  const lostStarted = await json<{ dispatch: { id: string; state: string } }>(await f.human("POST", `${task.path}/dispatch`, {
    connectionId: f.connectionId, agentId: dispatchAgent.id, idempotencyKey: "dispatch-cutoff-unknown",
  }));
  expect(lostStarted.dispatch.state).toBe("running");
  await f.desk.bridge.drain();
  const lost = f.desk.store.tasks.getDispatch(lostStarted.dispatch.id)!;
  expect(lost.state).toBe("unknown");
  expect(lost.error).toBe(`${"u".repeat(480)} [REDACTED] tail`);
  expect(lost.error!.length).toBeLessThanOrEqual(500);
});
