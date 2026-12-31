import Database from "better-sqlite3";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ReviewBriefDecideResponseDto,
  ReviewBriefDetailDto,
  StageContextReviewBriefDto,
} from "../shared/dto/review-brief.js";
import { SHARE_HEADER } from "@shared/share-link.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { migration as approveAnnotationsMigration } from "../server/store/migrations/20261231120100-review-brief-approve-annotations.js";
import {
  authed,
  bindTaskSnapshot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  fixturePassphrase,
  login,
} from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

async function boot(session: FakeSession) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-brief-approve-ann-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: root, FOLIO_BASE_URL: "http://folio.test" },
    { opener: () => session, serveClient: false },
  );
  opened.push({ root, close: () => desk.close() });
  return { desk, passphrase: fixturePassphrase(desk.store) };
}

async function humanJson(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentJson(
  desk: OpenedFolio,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  return {
    isError: Boolean(body.result?.isError),
    text: body.result?.content?.[0]?.text ?? "",
    payload: body.result?.isError ? null : JSON.parse(body.result!.content![0]!.text) as Record<string, unknown>,
  };
}

function briefBody(overrides: Record<string, unknown> = {}) {
  return {
    kind: "decision",
    title: "Approve with annotations brief",
    bottomLine: "Proceed while carrying forward non-blocking review guidance.",
    approvalEffect: "complete_stage",
    sections: [
      { id: "sec_arch", heading: "Architecture", body: "Atomic write inside SQLite transaction." },
      { id: "sec_copy", heading: "LongHeading_".repeat(12), body: "Detailed copy guidelines for the next stage." },
    ],
    decisions: [
      {
        id: "dec_1",
        prompt: "Select rollout path",
        options: [
          { id: "opt_a", label: "Dual path", recommended: true, pros: ["Low friction"], cons: [] },
          { id: "opt_b", label: "Strict reject", pros: ["Simple"], cons: ["Extra round"] },
        ],
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("review brief approve-with-annotations dual path contract", () => {
  it("migrates legacy CHECK constraint idempotently while preserving rows and foreign keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-brief-mig-"));
    const dbPath = path.join(root, "legacy.sqlite");
    const db = new Database(dbPath);
    try {
      db.pragma("foreign_keys = ON");
      db.exec(`
        CREATE TABLE tasks (id TEXT PRIMARY KEY);
        CREATE TABLE task_review_briefs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE);
        CREATE TABLE task_review_brief_annotations (
          id TEXT PRIMARY KEY,
          brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          short_id TEXT NOT NULL,
          rev INTEGER NOT NULL,
          anchor_type TEXT NOT NULL CHECK(anchor_type IN ('section', 'excerpt')),
          section_id TEXT,
          section_heading TEXT NOT NULL DEFAULT '',
          quote TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'addressed', 'dismissed')),
          submitted_mode TEXT NOT NULL CHECK(submitted_mode IN ('reject', 'ask')),
          submitted_comment_id TEXT,
          addressed_in_rev INTEGER,
          addressed_at TEXT,
          addressed_by TEXT,
          actor_type TEXT NOT NULL CHECK(actor_type IN ('human', 'agent')),
          actor_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (brief_id, short_id)
        );
        CREATE INDEX idx_review_brief_annotations_brief ON task_review_brief_annotations(brief_id, status, rev);
        INSERT INTO tasks(id) VALUES ('tsk_1');
        INSERT INTO task_review_briefs(id, task_id) VALUES ('rb_1', 'tsk_1');
        INSERT INTO task_review_brief_annotations(
          id, brief_id, task_id, short_id, rev, anchor_type, section_id, section_heading,
          quote, body, status, submitted_mode, actor_type, actor_name, created_at, updated_at
        ) VALUES
          ('ann_1', 'rb_1', 'tsk_1', 'a1', 1, 'section', 's1', 'H1', '', 'legacy reject', 'open', 'reject', 'human', 'Owner', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('ann_2', 'rb_1', 'tsk_1', 'a2', 1, 'excerpt', 's1', 'H1', 'q', 'legacy ask', 'addressed', 'ask', 'human', 'Owner', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      `);

      // Before migration, 'approve' must fail CHECK constraint
      expect(() => {
        db.prepare(`
          INSERT INTO task_review_brief_annotations(
            id, brief_id, task_id, short_id, rev, anchor_type, section_id, section_heading,
            quote, body, status, submitted_mode, actor_type, actor_name, created_at, updated_at
          ) VALUES ('ann_bad', 'rb_1', 'tsk_1', 'a3', 1, 'section', 's1', 'H1', '', 'bad', 'open', 'approve', 'human', 'Owner', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
        `).run();
      }).toThrow();

      // Run migration -> restores FK, preserves existing rows, keeps index & unique, allows 'approve'
      approveAnnotationsMigration.up(db);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const rows = db.prepare("SELECT id, submitted_mode, body, status FROM task_review_brief_annotations ORDER BY id").all();
      expect(rows).toEqual([
        { id: "ann_1", submitted_mode: "reject", body: "legacy reject", status: "open" },
        { id: "ann_2", submitted_mode: "ask", body: "legacy ask", status: "addressed" },
      ]);
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_review_brief_annotations_brief'").get();
      expect(idx).toEqual({ name: "idx_review_brief_annotations_brief" });

      db.prepare(`
        INSERT INTO task_review_brief_annotations(
          id, brief_id, task_id, short_id, rev, anchor_type, section_id, section_heading,
          quote, body, status, submitted_mode, actor_type, actor_name, created_at, updated_at
        ) VALUES ('ann_3', 'rb_1', 'tsk_1', 'a3', 1, 'section', 's1', 'H1', '', 'approved guidance', 'open', 'approve', 'human', 'Owner', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')
      `).run();

      // Unique (brief_id, short_id) still enforced
      expect(() => {
        db.prepare(`
          INSERT INTO task_review_brief_annotations(
            id, brief_id, task_id, short_id, rev, anchor_type, section_id, section_heading,
            quote, body, status, submitted_mode, actor_type, actor_name, created_at, updated_at
          ) VALUES ('ann_dup', 'rb_1', 'tsk_1', 'a3', 1, 'section', 's1', 'H1', '', 'dup', 'open', 'approve', 'human', 'Owner', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')
        `).run();
      }).toThrow();

      // Second run is an idempotent no-op
      approveAnnotationsMigration.up(db);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.prepare("SELECT COUNT(*) AS n FROM task_review_brief_annotations").get()).toEqual({ n: 3 });
    } finally {
      db.close();
      await cleanup(root);
    }
  });

  it("exposes capabilities, persists non-blocking approval annotations, enforces validation/idempotency/redaction, and propagates to continue_stage and downstream stage context with zero leakage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    // Capabilities discovery
    const health = await (await desk.app.request("http://localhost/health")).json() as { capabilities?: Record<string, unknown> };
    const meta = await (await desk.app.request("http://localhost/api/meta")).json() as { capabilities?: Record<string, unknown> };
    expect(health.capabilities?.reviewBriefApproveAnnotations).toBe(1);
    expect(meta.capabilities?.reviewBriefApproveAnnotations).toBe(1);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "DualPath",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "TwoStage",
      catalogConnectionId: connectionId,
      stages: [
        { name: "Design", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true, allowAgentDispatch: true },
        { name: "Impl", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Dual path brief task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    const { task: peer } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Linked peer",
      projectId: project.id,
    })).json() as { task: { id: string } };
    await humanJson(desk, auth, "POST", `/api/tasks/${peer.id}/links`, { targetTaskId: task.id, relation: "relates_to" });
    const shareRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/shares`, {
      preset: "1h",
      includeComments: true,
      includeWorkflow: true,
    });
    expect(shareRes.status).toBe(201);
    const { token: shareToken } = await shareRes.json() as { token: string };

    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();

    const designToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const designTask = desk.store.tasks.getTask(task.id)!;

    // 1) continue_stage brief approved with 2 annotations (section + excerpt)
    const sub1 = await agentJson(desk, designToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    expect(sub1.status).toBe(201);
    const { brief: brief1 } = await sub1.json() as { brief: ReviewBriefDetailDto };

    // Validation failures (400)
    const baseDecide = {
      action: "approve",
      expectedStageId: designTask.current_stage_id,
      expectedRunId: designTask.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_a" }],
    };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, {
      ...baseDecide,
      annotations: Array.from({ length: 31 }, (_, i) => ({ anchorType: "section", sectionId: "sec_arch", body: `note ${i}` })),
    })).status).toBe(400);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, {
      ...baseDecide,
      annotations: [{ anchorType: "section", sectionId: "sec_arch", quote: "disallowed quote", body: "bad" }],
    })).status).toBe(400);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, {
      ...baseDecide,
      annotations: [{ anchorType: "excerpt", sectionId: "sec_arch", quote: "", body: "missing quote" }],
    })).status).toBe(400);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, {
      ...baseDecide,
      annotations: Array.from({ length: 12 }, (_, i) => ({ anchorType: "section", sectionId: "sec_arch", body: "x".repeat(3200) + i })),
    })).status).toBe(400);
    // Run token still forbidden (403)
    expect((await agentJson(desk, designToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs/${brief1.id}/decide`, baseDecide)).status).toBe(403);

    const syntheticSecret = ["tok", "sensitive", "98421"].join("_");
    const secretMarker = ["bear", "er ", "sk", "-", "approve", "ann", "984210"].join("");
    const longBody = `APPROVAL_BODY_EXCERPT_${"z".repeat(340)}`;
    const longQuote = `APPROVAL_QUOTE_${"q".repeat(240)}`;
    const decideBody = {
      ...baseDecide,
      idempotencyKey: "idem_approve_ann_1",
      annotations: [
        {
          anchorType: "section",
          sectionId: "sec_arch",
          body: `Keep retry clean (${secretMarker})`,
        },
        {
          anchorType: "excerpt",
          sectionId: "sec_copy",
          quote: longQuote,
          body: longBody,
        },
      ],
    };

    const appRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, decideBody);
    expect(appRes.status).toBe(200);
    const appJson = await appRes.json() as ReviewBriefDecideResponseDto;
    expect(appJson.brief.status).toBe("approved");
    expect(appJson.createdAnnotations).toHaveLength(2);
    expect(appJson.createdAnnotations[0]).toMatchObject({
      shortId: "a1",
      submittedMode: "approve",
      status: "open",
      anchorType: "section",
      sectionId: "sec_arch",
      submittedCommentId: appJson.commentId,
    });
    expect(appJson.createdAnnotations[0]!.body).not.toContain("approveann984210");
    expect(appJson.createdAnnotations[0]!.body).toContain("[REDACTED]");
    expect(appJson.createdAnnotations[1]).toMatchObject({
      shortId: "a2",
      submittedMode: "approve",
      status: "open",
      anchorType: "excerpt",
      sectionId: "sec_copy",
    });

    // Non-blocking count parity between ReviewBriefsStore and InboxQueriesStore
    expect(appJson.brief.openAnnotationCount).toBe(0);
    expect(appJson.brief.totalAnnotationCount).toBe(2);
    expect(desk.store.reviewBriefs.countAnnotations(brief1.id)).toEqual({ open: 0, total: 2 });
    expect(desk.store.inbox.countBriefAnnotationsByBriefIds([brief1.id]).get(brief1.id)).toEqual({ open: 0, total: 2 });

    // Audit comment contains short IDs only (no quote/body leaked)
    const auditComment = desk.store.collaboration.getComment(appJson.commentId!)!;
    expect(auditComment.body).toContain("a1, a2");
    expect(auditComment.body).not.toContain("Keep retry clean");
    expect(auditComment.body).not.toContain("APPROVAL_QUOTE_");
    expect(auditComment.body).not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(auditComment.internal_brief_id).toBe(brief1.id);

    // continue_stage prompt includes non-blocking approval annotation refs without leaking bodies
    expect(appJson.continuation?.status).toBe("dispatched");
    const continueSend = session.sends.at(-1)!;
    expect(continueSend.text).toContain("Approval annotations (non-blocking guidance): 2 (a1, a2)");
    expect(continueSend.text).toContain("get_review_brief");
    expect(continueSend.text).not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(continueSend.text).not.toContain("APPROVAL_QUOTE_");

    // Idempotent replay returns same createdAnnotations without duplicate rows
    const replayRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, decideBody);
    expect(replayRes.status).toBe(200);
    const replayJson = await replayRes.json() as ReviewBriefDecideResponseDto;
    expect(replayJson.createdAnnotations.map((a) => a.id)).toEqual(appJson.createdAnnotations.map((a) => a.id));
    expect(desk.store.reviewBriefs.countAnnotations(brief1.id)).toEqual({ open: 0, total: 2 });

    // Same idempotency key with different annotation payload returns 409 idempotency_conflict
    const conflictRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief1.id}/decide`, {
      ...decideBody,
      annotations: [{ anchorType: "section", sectionId: "sec_arch", body: "Tampered body" }],
    });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json() as { error: { code: string } }).error.code).toBe("idempotency_conflict");

    // Run token cannot PATCH annotation status (403)
    const patchForbidden = await agentJson(
      desk,
      designToken,
      "PATCH",
      `/api/agent/v1/tasks/${task.id}/briefs/${brief1.id}/annotations/${appJson.createdAnnotations[0]!.id}`,
      { status: "addressed" },
    );
    expect(patchForbidden.status).toBe(403);

    // Zero leakage on share endpoint and linked task context
    const shareView = await desk.app.request(`http://localhost/api/share`, {
      headers: { [SHARE_HEADER]: shareToken },
    });
    const shareText = await shareView.text();
    expect(shareText).not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(shareText).not.toContain("APPROVAL_QUOTE_");
    expect(shareText).not.toContain("Keep retry clean");
    expect(shareText).not.toContain(syntheticSecret);

    // Events do not leak approval annotation body or quote
    const eventsText = JSON.stringify(desk.store.workflow.listTaskEvents({ taskId: task.id, afterSeq: 0, limit: 100 }));
    expect(eventsText).not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(eventsText).not.toContain("APPROVAL_QUOTE_");

    // Complete Design stage -> Impl stage starts and falls back to Design's approved brief with open approval annotations
    const deliverRes = await mcpCall(desk, designToken, "deliver_stage", {
      taskId: task.id,
      stageRunId: designTask.current_run_id,
      summary: "Design done",
    });
    expect(deliverRes.isError).toBe(false);
    await desk.bridge.drain();

    const implToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const implCtx = await mcpCall(desk, implToken, "get_task_context", { mode: "stage" });
    expect(implCtx.isError).toBe(false);
    const rb = implCtx.payload!.reviewBrief as StageContextReviewBriefDto;
    expect(rb).not.toBeNull();
    expect(rb.id).toBe(brief1.id);
    expect(rb.status).toBe("approved");
    expect(rb.openAnnotationCount).toBe(0);
    expect(rb.openAnnotationRefs).toEqual([]);
    expect(rb.approvalAnnotationCount).toBe(2);
    expect(rb.approvalAnnotationRefs).toEqual(["a1", "a2"]);
    expect(rb.approvalAnnotations).toHaveLength(2);
    expect(rb.approvalAnnotations![0]!.body).toContain("[REDACTED]");
    expect(rb.approvalAnnotations![1]!.truncated).toBe(true);
    expect(rb.approvalAnnotations![1]!.sectionHeading.length).toBeLessThanOrEqual(120);
    expect(rb.approvalAnnotations![1]!.quote.length).toBeLessThanOrEqual(200);
    expect(rb.approvalAnnotations![1]!.body.length).toBeLessThanOrEqual(300);
    // Section body must not be inlined in mode: "stage"
    expect(JSON.stringify(rb)).not.toContain("Detailed copy guidelines for the next stage.");

    // Zero leakage on delivery_summary
    const designRun = desk.store.runs.getStageRun(designTask.current_run_id!)!;
    expect(designRun.delivery_summary ?? "").not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(designRun.delivery_summary ?? "").not.toContain("APPROVAL_QUOTE_");

    // Once both approval annotations are manually resolved, Impl context no longer falls back to brief1
    for (const ann of appJson.createdAnnotations) {
      const patchRes = await humanJson(
        desk,
        auth,
        "PATCH",
        `/api/tasks/${task.id}/briefs/${brief1.id}/annotations/${ann.id}`,
        { status: "addressed" },
      );
      expect(patchRes.status).toBe(200);
    }
    const implCtxAfter = await mcpCall(desk, implToken, "get_task_context", { mode: "stage" });
    expect(implCtxAfter.payload!.reviewBrief).toBeNull();

    // Linked peer task still sees zero brief/annotation leakage
    const peerRes = await humanJson(desk, auth, "GET", `/api/tasks/${peer.id}`);
    const peerText = await peerRes.text();
    expect(peerText).not.toContain("APPROVAL_BODY_EXCERPT_");
    expect(peerText).not.toContain("APPROVAL_QUOTE_");
  });

  it("propagates approval annotations when a continue_stage wakeup is dispatched from queue", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "QueueProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "QueueTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Plan", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: false }],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Queued continue brief",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };

    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();

    const created = session.creates.at(-1)!;
    const runToken = created.options.env!.FOLIO_TOKEN!;
    const currentTask = desk.store.tasks.getTask(task.id)!;

    // Set inject_folio_mcp = 0 to also verify the uninjected prompt phrasing
    desk.store.connections.updateConnection(connectionId, { inject_folio_mcp: 0, updated_at: new Date().toISOString() });

    const sub = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    const { brief } = await sub.json() as { brief: ReviewBriefDetailDto };

    // Record queued resume with approval annotations and dispatch via ResourceResumeFlow
    const now = new Date().toISOString();
    const flow = desk.engine.briefDecisionFlows().resourceResume;
    const run = desk.store.runs.getStageRun(currentTask.current_run_id!)!;
    const stage = desk.store.workflow.getTaskStage(currentTask.current_stage_id!)!;
    const record = {
      kind: "brief_continue" as const,
      messageId: `brief-continue:${brief.id}:v1:${run.id}`,
      sourceRef: brief.id,
      connectionId,
      endpointGeneration: desk.store.connections.getConnection(connectionId)!.endpoint_generation,
      agentId: created.agentId,
      phase: "sending" as const,
      updatedAt: now,
      meta: {
        briefId: brief.id,
        rev: 1,
        decisionCount: 1,
        approvalAnnotationCount: 2,
        approvalAnnotationRefs: ["a1", "a2"],
      },
    };
    desk.store.runs.updateStageRun(run.id, { resource_resume_json: JSON.stringify(record), updated_at: now });
    await flow.dispatchClaimedResume({ record, task: currentTask, run, stage });

    const sent = session.sends.at(-1)!;
    expect(sent.text).toContain("Approval annotations (non-blocking guidance): 2 (a1, a2)");
    expect(sent.text).toContain("in Folio");
    expect(sent.text).not.toContain("get_review_brief");
  });
});
