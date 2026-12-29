import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { parseAcceptanceChecklist } from "../shared/acceptance-checklist.js";
import { normalizeAnnotationBox } from "../shared/comment-semantics.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { presentComment } from "../server/api/present.js";
import { readRedactor } from "../server/read-redact.js";
import { notifyCommentStages } from "../server/domain/comment-notification.js";
import {
  authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent,
} from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

async function sendHuman(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function uploadHumanAttachment(
  desk: OpenedFolio,
  auth: Auth,
  taskId: string,
  filename: string,
  content: Buffer | string,
  mimeType: string,
) {
  const form = new FormData();
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  form.set("file", new File([new Uint8Array(bytes)], filename, { type: mimeType }));
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf },
    body: form,
  });
  expect(response.status).toBe(201);
  return (await response.json() as { attachment: { id: string; filename: string; mimeType: string } }).attachment;
}

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message: string } };
  return {
    isError: Boolean(body.result?.isError || body.error),
    text: body.result?.content?.[0]?.text ?? body.error?.message ?? "",
    parsed: (() => {
      try {
        return JSON.parse(body.result?.content?.[0]?.text ?? "null") as Record<string, unknown>;
      } catch {
        return null;
      }
    })(),
  };
}

describe("comment media, annotations and refs migration", () => {
  it("adds nullable columns idempotently on legacy databases without altering existing rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-comment-media-mig-"));
    try {
      const file = path.join(root, "desk.sqlite");
      const first = new FolioStore(file);
      const now = "2026-01-01T00:00:00.000Z";
      first.tasks.insertProject({ id: "prj_mig", name: "迁移", summary: "", created_at: now, updated_at: now });
      first.tasks.insertTask({
        id: "tsk_mig", project_id: "prj_mig", title: "存量任务", description: "", status: "backlog",
        owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
        next_action: "", acceptance_criteria: "", created_at: now, updated_at: now,
      });
      first.collaboration.insertComment({
        id: "cmt_legacy", task_id: "tsk_mig", stage_run_id: null, actor_type: "human", actor_name: "Owner",
        body: "存量普通评论", created_at: now,
      });
      first.close();

      // Simulate an older database before migration 017 by dropping the 4 columns on a rebuilt legacy table.
      const raw = new Database(file);
      raw.pragma("foreign_keys = OFF");
      raw.exec(`
        CREATE TABLE comments_old AS SELECT
          id, task_id, stage_run_id, actor_type, actor_name, body, created_at,
          notification_json, mentions_json, notify_submission_id, seq, kind, status,
          scope, scope_stage_id, summary, parent_comment_id, target_item_id, items_json,
          resolved_by, resolved_at, resolved_by_comment_id, superseded_by_comment_id, idempotency_key
        FROM comments;
        DROP TABLE comments;
        ALTER TABLE comments_old RENAME TO comments;
      `);
      raw.close();

      const upgraded = new FolioStore(file);
      const cols = (upgraded.db.prepare("PRAGMA table_info(comments)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual(expect.arrayContaining([
        "attachment_ids_json",
        "artifact_ids_json",
        "annotations_json",
        "refs_json",
      ]));
      const row = upgraded.collaboration.getComment("cmt_legacy")!;
      expect(row.attachment_ids_json).toBeNull();
      expect(row.artifact_ids_json).toBeNull();
      expect(row.annotations_json).toBeNull();
      expect(row.refs_json).toBeNull();
      const dto = presentComment(row, readRedactor(upgraded));
      expect(dto).not.toHaveProperty("attachmentIds");
      expect(dto).not.toHaveProperty("artifactIds");
      expect(dto).not.toHaveProperty("imageAnnotations");
      expect(dto).not.toHaveProperty("refs");
      upgraded.close();

      // Reopen a second time to verify idempotency.
      const second = new FolioStore(file);
      expect(second.collaboration.getComment("cmt_legacy")?.body).toBe("存量普通评论");
      second.close();
    } finally {
      await cleanup(root);
    }
  });
});

describe("comment media, annotations, refs write validation and immutability", () => {
  it("validates ownership, image mime, normalized boxes, refs (including archived stages), immutability, redaction, and share isolation", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);

    const projectRes = await sendHuman(desk, auth, "POST", "/api/projects", {
      name: "评论增强", defaultConnectionId: connectionId, defaultCwd: "/work/app",
    });
    expect(projectRes.status).toBe(201);
    const projectId = (await projectRes.json() as { project: { id: string } }).project.id;

    const templateRes = await sendHuman(desk, auth, "POST", "/api/templates", {
      name: "双阶段",
      catalogConnectionId: connectionId,
      stages: [
        {
          name: "规划", position: 0, kind: "agent", autoAdvance: false, promptTemplate: "规划",
          allowAgentSubmitSetupProposal: true,
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
        {
          name: "实现", position: 1, kind: "agent", autoAdvance: true, promptTemplate: "实现",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
      ],
    });
    expect(templateRes.status).toBe(201);
    const templateId = (await templateRes.json() as { template: { id: string } }).template.id;

    const taskRes = await sendHuman(desk, auth, "POST", "/api/tasks", {
      projectId,
      title: "主任务",
      templateId,
      acceptanceCriteria: "- 支持贴图预览\n- 支持框选标注\n",
    });
    expect(taskRes.status).toBe(201);
    const taskId = (await taskRes.json() as { task: { id: string } }).task.id;

    const otherTaskRes = await sendHuman(desk, auth, "POST", "/api/tasks", { projectId, title: "另一任务" });
    expect(otherTaskRes.status).toBe(201);
    const otherTaskId = (await otherTaskRes.json() as { task: { id: string } }).task.id;

    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const startedTask = desk.store.tasks.getTask(taskId)!;
    const activeRunId = startedTask.current_run_id!;
    const stageToken = bindRunToken(desk.store, activeRunId);

    // Seed an archived stage + historical run to ensure stage_run refs cover archived stages.
    const archivedStageId = "tstg_archived_legacy";
    const archivedRunId = "run_archived_legacy";
    const now = new Date().toISOString();
    desk.store.db.prepare(`
      INSERT INTO task_stages(id, task_id, position, name, kind, prompt_template, auto_advance, status, created_at, updated_at, archived_at)
      VALUES (?, ?, 0, '旧版初稿', 'agent', '', 1, 'delivered', ?, ?, ?)
    `).run(archivedStageId, taskId, now, now, now);
    desk.store.db.prepare(`
      INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, started_at, finished_at, updated_at)
      VALUES (?, ?, ?, 2, 'agent', 'delivered', ?, ?, ?)
    `).run(archivedRunId, taskId, archivedStageId, now, now, now);

    // Upload image + text on taskId, and an image on otherTaskId.
    const img = await uploadHumanAttachment(desk, auth, taskId, "screen.png", TINY_PNG, "image/png");
    const txt = await uploadHumanAttachment(desk, auth, taskId, "notes.txt", "hello", "text/plain");
    const foreignImg = await uploadHumanAttachment(desk, auth, otherTaskId, "other.png", TINY_PNG, "image/png");

    // Add artifacts on both tasks.
    const artRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/artifacts`, {
      label: "设计稿", href: "https://example.com/design",
    });
    expect(artRes.status).toBe(201);
    const artifactId = (await artRes.json() as { artifact: { id: string } }).artifact.id;

    const foreignArtRes = await sendHuman(desk, auth, "POST", `/api/tasks/${otherTaskId}/artifacts`, {
      label: "外部产物", href: "https://example.com/other",
    });
    expect(foreignArtRes.status).toBe(201);
    const foreignArtifactId = (await foreignArtRes.json() as { artifact: { id: string } }).artifact.id;

    const criteria = parseAcceptanceChecklist(startedTask.acceptance_criteria);
    expect(criteria).toHaveLength(2);

    // 1. Human POST with deduped attachments, artifacts, rounded+clamped annotations, and all 4 ref kinds (including archived stage_run).
    const createdRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "请核对截图中的两处边距问题",
      kind: "change_request",
      attachmentIds: [img.id, txt.id, img.id],
      artifactIds: [artifactId, artifactId],
      imageAnnotations: [
        { attachmentId: img.id, x: 0.12346, y: 0.25, width: 0.33334, height: 0.2, note: "  头部间距过大  " },
        { attachmentId: img.id, x: 0.5, y: 0.5, width: 0.5000005, height: 0.5, note: "右边界微差" },
      ],
      refs: [
        { kind: "criterion", index: 1 },
        { kind: "criterion", id: criteria[0]!.itemKey, index: 1 }, // duplicate of above
        { kind: "stage_run", id: archivedRunId },
        { kind: "artifact", id: artifactId },
        { kind: "attachment", id: img.id },
      ],
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json() as {
      comment: {
        id: string;
        attachmentIds: string[];
        artifactIds: string[];
        imageAnnotations: Array<{ id: string; attachmentId: string; x: number; y: number; width: number; height: number; note: string }>;
        refs: Array<{ kind: string; id: string; label: string }>;
      };
    }).comment;
    expect(created.attachmentIds).toEqual([img.id, txt.id]);
    expect(created.artifactIds).toEqual([artifactId]);
    expect(created.imageAnnotations).toEqual([
      { id: "1", attachmentId: img.id, x: 0.1235, y: 0.25, width: 0.3333, height: 0.2, note: "头部间距过大" },
      { id: "2", attachmentId: img.id, x: 0.5, y: 0.5, width: 0.5, height: 0.5, note: "右边界微差" },
    ]);
    expect(created.refs).toEqual([
      { kind: "criterion", id: criteria[0]!.itemKey, label: "#1 支持贴图预览" },
      { kind: "stage_run", id: archivedRunId, label: "旧版初稿 #2" },
      { kind: "artifact", id: artifactId, label: "设计稿" },
      { kind: "attachment", id: img.id, label: "screen.png" },
    ]);

    // 2. Reject invalid inputs: non-image annotation, cross-task assets, out-of-bounds box, mismatched criterion id+index.
    const nonImgRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      imageAnnotations: [{ attachmentId: txt.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "text file" }],
    });
    expect(nonImgRes.status).toBe(400);

    const foreignAttRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      attachmentIds: [foreignImg.id],
    });
    expect(foreignAttRes.status).toBe(400);

    const foreignArtErr = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      artifactIds: [foreignArtifactId],
    });
    expect(foreignArtErr.status).toBe(400);

    const outOfBoundsRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      imageAnnotations: [{ attachmentId: img.id, x: 0.8, y: 0.1, width: 0.25, height: 0.2, note: "overflow" }],
    });
    expect(outOfBoundsRes.status).toBe(400);

    const tooSmallBoxRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      imageAnnotations: [{ attachmentId: img.id, x: 0.1, y: 0.1, width: 0.004, height: 0.2, note: "tiny" }],
    });
    expect(tooSmallBoxRes.status).toBe(400);

    const mismatchedCriterionRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "bad",
      refs: [{ kind: "criterion", id: criteria[0]!.itemKey, index: 2 }],
    });
    expect(mismatchedCriterionRes.status).toBe(400);

    // 3. Immutability: PATCH cannot mutate attachmentIds, artifactIds, imageAnnotations, or refs.
    for (const forbiddenField of [
      { attachmentIds: [img.id] },
      { artifactIds: [artifactId] },
      { imageAnnotations: [] },
      { refs: [] },
    ]) {
      const patchRes = await sendHuman(desk, auth, "PATCH", `/api/tasks/${taskId}/comments/${created.id}`, forbiddenField);
      expect(patchRes.status).toBe(400);
      const errBody = await patchRes.json() as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("bad_field");
    }

    // 4. Setup stage redacts secrets inside imageAnnotations[].note via MCP add_comment.
    const runtimeSecret = ["folio", "sec", "redaction", "probe", "987654321"].join("_");
    desk.secrets.set("test:probe", runtimeSecret);
    const mcpResult = await callMcp(desk, stageToken, "add_comment", {
      body: `附带凭证 ${runtimeSecret}`,
      kind: "question",
      attachmentIds: [img.id],
      imageAnnotations: [
        { attachmentId: img.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: `泄露检查 ${runtimeSecret}` },
      ],
      refs: [{ kind: "criterion", id: criteria[1]!.itemKey }],
    });
    expect(mcpResult.isError).toBe(false);
    const mcpComment = (mcpResult.parsed as { comment: { body: string; imageAnnotations: Array<{ note: string }> } }).comment;
    expect(mcpComment.body).not.toContain(runtimeSecret);
    expect(mcpComment.imageAnnotations[0]!.note).not.toContain(runtimeSecret);

    // 5. Public share view never leaks attachments, artifacts, annotations, or refs.
    const shareRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/shares`, {
      preset: "1d", includeComments: true, includeWorkflow: false,
    });
    expect(shareRes.status).toBe(201);
    const shareToken = (await shareRes.json() as { token: string }).token;
    const publicShare = await desk.app.request("http://localhost/api/share", {
      headers: { "x-folio-share-token": shareToken },
    });
    expect(publicShare.status).toBe(200);
    const sharePayload = await publicShare.json() as { comments: Array<Record<string, unknown>> };
    expect(sharePayload.comments.length).toBeGreaterThanOrEqual(2);
    for (const shareComment of sharePayload.comments) {
      expect(shareComment).not.toHaveProperty("attachmentIds");
      expect(shareComment).not.toHaveProperty("artifactIds");
      expect(shareComment).not.toHaveProperty("imageAnnotations");
      expect(shareComment).not.toHaveProperty("refs");
    }
  });
});

describe("stage commentContext budgeting and @stage notification headers", () => {
  it("enforces per-comment and global annotation limits in stage context and emits pure English notification headers", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);

    const projectRes = await sendHuman(desk, auth, "POST", "/api/projects", {
      name: "预算验证", defaultConnectionId: connectionId, defaultCwd: "/work/app",
    });
    const projectId = (await projectRes.json() as { project: { id: string } }).project.id;

    const templateRes = await sendHuman(desk, auth, "POST", "/api/templates", {
      name: "单阶段",
      catalogConnectionId: connectionId,
      stages: [
        {
          name: "开发", position: 0, kind: "agent", autoAdvance: true, promptTemplate: "实现",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
      ],
    });
    const templateId = (await templateRes.json() as { template: { id: string } }).template.id;
    const taskRes = await sendHuman(desk, auth, "POST", "/api/tasks", {
      projectId,
      title: "上下文有界",
      templateId,
      acceptanceCriteria: Array.from({ length: 8 }, (_, i) => `- 验收条 ${i + 1} ${"长描述".repeat(30)}`).join("\n"),
    });
    const taskId = (await taskRes.json() as { task: { id: string } }).task.id;
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const startedTask = desk.store.tasks.getTask(taskId)!;
    const stageToken = bindRunToken(desk.store, startedTask.current_run_id!);

    // Upload 12 images and create 12 artifacts.
    const attachments: Array<{ id: string; filename: string }> = [];
    const artifacts: Array<{ id: string; label: string }> = [];
    for (let i = 0; i < 12; i += 1) {
      attachments.push(await uploadHumanAttachment(desk, auth, taskId, `img-${i + 1}.png`, TINY_PNG, "image/png"));
      const art = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/artifacts`, {
        label: `产物 ${i + 1}`, href: `https://example.com/a/${i + 1}`,
      });
      artifacts.push((await art.json() as { artifact: { id: string; label: string } }).artifact);
    }

    // Create 5 open comments, each with 6 annotations -> total 30 annotations, exceeding both per-comment (5) and global (20) caps.
    // Also attach 12 attachments, 12 artifacts, 7 refs, and 2 child items on the newest comment to verify child items don't duplicate extras.
    for (let c = 0; c < 5; c += 1) {
      const res = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
        body: `开放评论 ${c + 1}`,
        kind: "change_request",
        attachmentIds: attachments.map((a) => a.id),
        artifactIds: artifacts.map((a) => a.id),
        imageAnnotations: Array.from({ length: 6 }, (_, j) => ({
          attachmentId: attachments[0]!.id,
          x: 0.05 * j,
          y: 0.1,
          width: 0.1,
          height: 0.1,
          note: `标注 ${c + 1}-${j + 1} ${"说明文字".repeat(40)}`,
        })),
        refs: Array.from({ length: 7 }, (_, r) => ({ kind: "criterion", index: r + 1 })),
        ...(c === 4 ? { items: [{ text: "子条目不重复携带附件摘要", kind: "change_request" }] } : {}),
      });
      expect(res.status).toBe(201);
    }

    const stageCtx = await callMcp(desk, stageToken, "get_task_context", { mode: "stage" });
    expect(stageCtx.isError).toBe(false);
    const commentContext = (stageCtx.parsed as {
      commentContext: {
        openFollowUps: Array<{
          itemId: string | null;
          attachmentIds?: string[];
          omittedAttachments?: number;
          artifactIds?: string[];
          omittedArtifacts?: number;
          annotations?: Array<{ note: string }>;
          omittedAnnotations?: number;
          refs?: Array<{ label: string }>;
          omittedRefs?: number;
        }>;
      };
    }).commentContext;

    const childEntry = commentContext.openFollowUps.find((entry) => entry.itemId !== null);
    expect(childEntry).toBeTruthy();
    expect(childEntry).not.toHaveProperty("attachmentIds");
    expect(childEntry).not.toHaveProperty("annotations");
    expect(childEntry).not.toHaveProperty("refs");

    const commentEntries = commentContext.openFollowUps.filter((entry) => entry.itemId === null);
    expect(commentEntries).toHaveLength(5);
    let globalInlineAnnotations = 0;
    for (const entry of commentEntries) {
      expect(entry.attachmentIds?.length).toBe(10);
      expect(entry.omittedAttachments).toBe(2);
      expect(entry.artifactIds?.length).toBe(10);
      expect(entry.omittedArtifacts).toBe(2);
      expect(entry.refs?.length).toBe(5);
      expect(entry.omittedRefs).toBe(2);
      for (const ref of entry.refs ?? []) expect(ref.label.length).toBeLessThanOrEqual(80);
      for (const ann of entry.annotations ?? []) expect(ann.note.length).toBeLessThanOrEqual(120);
      globalInlineAnnotations += entry.annotations?.length ?? 0;
    }
    expect(globalInlineAnnotations).toBe(20);
    // 5th comment gets 0 inline annotations after the first 4 consume 5*4 = 20, and reports omittedAnnotations = 6.
    const fifth = commentEntries[4]!;
    expect(fifth.annotations).toBeUndefined();
    expect(fifth.omittedAnnotations).toBe(6);

    // Now test @stage real-time notification pure English headers + uninjected forbidden words.
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const run = desk.store.runs.getStageRun(startedTask.current_run_id!)!;
    const fakeAgentId = "agt_notify_check";
    desk.store.db.prepare("UPDATE stage_runs SET paseo_agent_id = ?, connection_id = ?, paseo_endpoint_generation = 1 WHERE id = ?")
      .run(fakeAgentId, connectionId, run.id);
    desk.store.db.prepare("UPDATE connections SET inject_folio_mcp = 0, endpoint_generation = 1 WHERE id = ?")
      .run(connectionId);

    const latestComment = desk.store.collaboration.listComments(taskId).at(-1)!;
    const sentMessages: string[] = [];
    const receipts = await notifyCommentStages(
      {
        store: desk.store,
        engine: desk.engine,
        bridge: {
          isLive: () => true,
          knownSecrets: () => [],
          inspectLive: async () => sampleAgent({
            id: fakeAgentId,
            status: "idle",
            resumable: true,
            archivedAt: null,
            pendingPermissions: [],
            labels: { "folio.task_id": taskId },
          }),
          send: async (_connId, _agentId, text) => {
            sentMessages.push(text);
          },
        },
      },
      desk.store.tasks.getTask(taskId)!,
      latestComment,
      [stage],
    );
    expect(receipts[0]?.status).toBe("sent");
    expect(sentMessages).toHaveLength(1);
    const delivered = sentMessages[0]!;
    expect(delivered).toContain("Attachments: ");
    expect(delivered).toContain("(+2 more)");
    expect(delivered).toContain("Artifacts: ");
    expect(delivered).toContain("Image annotations:");
    expect(delivered).toContain(`- #1 [${attachments[0]!.id} img-1.png] region (x=0.0000, y=0.1000, w=0.1000, h=0.1000):`);
    expect(delivered).toContain("References: criterion ");
    // Uninjected host forbidden-word guard (§86.1).
    expect(delivered).not.toContain("add_comment");
    expect(delivered).not.toContain("update_comment_status");
    expect(delivered).not.toContain("FOLIO_TOKEN");
    expect(delivered).not.toContain("FOLIO_BASE_URL");
  });

  it("covers Agent REST immutability/get_task_comments, closed-task rejection, dispatch redaction, notification folding, >20 caps, image mimes, -0 boxes, and activeDecisions budget", async () => {
    const negZero = normalizeAnnotationBox({ x: -0, y: -0, width: 0.2, height: 0.2 });
    expect(negZero).not.toBeNull();
    expect(Object.is(negZero!.x, 0)).toBe(true);
    expect(Object.is(negZero!.y, 0)).toBe(true);

    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);

    const projectId = (await (await sendHuman(desk, auth, "POST", "/api/projects", {
      name: "边界回归", defaultConnectionId: connectionId, defaultCwd: "/work/app",
    })).json() as { project: { id: string } }).project.id;

    const templateId = (await (await sendHuman(desk, auth, "POST", "/api/templates", {
      name: "派发模板",
      catalogConnectionId: connectionId,
      stages: [
        {
          name: "调度", position: 0, kind: "agent", autoAdvance: true, promptTemplate: "调度",
          allowAgentDispatch: true,
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
      ],
    })).json() as { template: { id: string } }).template.id;

    const taskId = (await (await sendHuman(desk, auth, "POST", "/api/tasks", {
      projectId, title: "边界验证任务", templateId, acceptanceCriteria: "- 验收 A\n",
    })).json() as { task: { id: string } }).task.id;
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const activeRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageToken = bindRunToken(desk.store, activeRunId);
    const adminToken = (await (await sendHuman(desk, auth, "POST", "/api/tokens", { name: "管理员" })).json() as { secret: string }).secret;

    // Previewable image mimes (jpeg, webp, gif) are accepted for annotations.
    const jpeg = await uploadHumanAttachment(desk, auth, taskId, "shot\nline.jpg", TINY_PNG, "image/jpeg");
    const webp = await uploadHumanAttachment(desk, auth, taskId, "shot.webp", TINY_PNG, "image/webp");
    const gif = await uploadHumanAttachment(desk, auth, taskId, "shot.gif", TINY_PNG, "image/gif");
    const art = (await (await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/artifacts`, {
      label: "多行\n产物名",
      href: `https://example.com/${"segment/".repeat(40)}`,
    })).json() as { artifact: { id: string } }).artifact;

    const multiMimeRes = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "支持多种图片格式",
      imageAnnotations: [
        { attachmentId: jpeg.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "jpeg" },
        { attachmentId: webp.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "webp" },
        { attachmentId: gif.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "gif" },
      ],
    });
    expect(multiMimeRes.status).toBe(201);

    // >20 caps are rejected with 400.
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "cap", attachmentIds: Array.from({ length: 21 }, () => jpeg.id),
    })).status).toBe(400);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "cap", artifactIds: Array.from({ length: 21 }, () => art.id),
    })).status).toBe(400);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "cap",
      imageAnnotations: Array.from({ length: 21 }, () => ({ attachmentId: jpeg.id, x: 0.1, y: 0.1, width: 0.1, height: 0.1, note: "n" })),
    })).status).toBe(400);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
      body: "cap", refs: Array.from({ length: 21 }, () => ({ kind: "artifact", id: art.id })),
    })).status).toBe(400);

    // Agent REST POST (dispatch stage redacts secrets even near 500-char note boundary), PATCH immutability, GET & MCP get_task_comments.
    const runtimeSecret = ["folio", "disp", "secret", "probe", "445566"].join("_");
    desk.secrets.set("test:dispatch", runtimeSecret);
    const boundaryNote = `${"a".repeat(498 - runtimeSecret.length)} ${runtimeSecret}`;
    expect(boundaryNote.length).toBeLessThanOrEqual(500);
    const agentPost = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${stageToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        body: `Agent 评论 ${runtimeSecret}`,
        kind: "decision",
        attachmentIds: [jpeg.id],
        artifactIds: [art.id],
        imageAnnotations: [
          { attachmentId: jpeg.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: boundaryNote },
          { attachmentId: webp.id, x: 0.2, y: 0.2, width: 0.2, height: 0.2, note: "决策标注 2" },
          { attachmentId: gif.id, x: 0.3, y: 0.3, width: 0.2, height: 0.2, note: "决策标注 3" },
          { attachmentId: jpeg.id, x: 0.4, y: 0.4, width: 0.2, height: 0.2, note: "决策标注 4" },
        ],
        refs: [{ kind: "artifact", id: art.id }],
      }),
    });
    expect(agentPost.status).toBe(201);
    const agentComment = (await agentPost.json() as { comment: { id: string; body: string; imageAnnotations: Array<{ note: string }> } }).comment;
    expect(agentComment.body).not.toContain(runtimeSecret);
    expect(agentComment.imageAnnotations[0]!.note).not.toContain(runtimeSecret);
    expect(agentComment.imageAnnotations[0]!.note.length).toBeLessThanOrEqual(500);

    const agentPatchForbidden = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments/${agentComment.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${stageToken}`, "content-type": "application/json" },
      body: JSON.stringify({ imageAnnotations: [] }),
    });
    expect(agentPatchForbidden.status).toBe(400);

    const mcpComments = await callMcp(desk, stageToken, "get_task_comments", { commentId: agentComment.id });
    expect(mcpComments.isError).toBe(false);
    expect((mcpComments.parsed as { comment: { attachmentIds: string[]; artifactIds: string[]; imageAnnotations: unknown[]; refs: unknown[] } }).comment).toMatchObject({
      attachmentIds: [jpeg.id],
      artifactIds: [art.id],
      refs: [{ kind: "artifact", id: art.id }],
    });

    // activeDecisions shares the 20-annotation global budget with openFollowUps (4 open comments * 5 = 20, leaving 0 for decision).
    for (let i = 0; i < 4; i += 1) {
      expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, {
        body: `开放项 ${i + 1}`,
        kind: "change_request",
        imageAnnotations: Array.from({ length: 5 }, (_, j) => ({
          attachmentId: jpeg.id, x: 0.1 * j, y: 0.1, width: 0.1, height: 0.1, note: `开放 ${i}-${j}`,
        })),
      })).status).toBe(201);
    }
    const stageCtx = await callMcp(desk, stageToken, "get_task_context", { mode: "stage" });
    const ctxData = (stageCtx.parsed as {
      commentContext: {
        openFollowUps: Array<{ annotations?: unknown[] }>;
        activeDecisions: Array<{ annotations?: unknown[]; omittedAnnotations?: number }>;
      };
    }).commentContext;
    const totalInline = [...ctxData.openFollowUps, ...ctxData.activeDecisions].reduce((sum, entry) => sum + (entry.annotations?.length ?? 0), 0);
    expect(totalInline).toBe(20);
    const decisionEntry = ctxData.activeDecisions.find((entry) => entry.omittedAnnotations === 4);
    expect(decisionEntry).toBeTruthy();
    expect(decisionEntry?.annotations).toBeUndefined();

    // Notification folds newlines in filename/artifact/ref, truncates long href, and redacts secrets in notes.
    desk.store.db.prepare("UPDATE attachments SET filename = ? WHERE id = ?").run("shot\nline.jpg", jpeg.id);
    const notifyCommentRow = desk.store.collaboration.getComment(agentComment.id)!;
    desk.store.db.prepare("UPDATE stage_runs SET paseo_agent_id = 'agt_fold', connection_id = ?, paseo_endpoint_generation = 1 WHERE id = ?")
      .run(connectionId, activeRunId);
    desk.store.db.prepare("UPDATE connections SET endpoint_generation = 1 WHERE id = ?").run(connectionId);
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const notifySecret = ["folio", "notify", "leak", "778899"].join("_");
    desk.store.db.prepare("UPDATE comments SET body = ? WHERE id = ?").run(`通知体 ${notifySecret}`, agentComment.id);
    const sent: string[] = [];
    await notifyCommentStages(
      {
        store: desk.store,
        engine: desk.engine,
        bridge: {
          isLive: () => true,
          knownSecrets: () => [notifySecret],
          inspectLive: async () => sampleAgent({ id: "agt_fold", status: "idle", resumable: true, archivedAt: null, pendingPermissions: [], labels: { "folio.task_id": taskId } }),
          send: async (_c, _a, text) => { sent.push(text); },
        },
      },
      desk.store.tasks.getTask(taskId)!,
      desk.store.collaboration.getComment(notifyCommentRow.id)!,
      [stage],
    );
    expect(sent).toHaveLength(1);
    const headerLines = sent[0]!.split("\n\n")[0]!.split("\n");
    const artLine = headerLines.find((line) => line.startsWith("Artifacts:"))!;
    expect(artLine).toContain("多行 产物名");
    expect(artLine).toContain("…");
    expect(headerLines.find((line) => line.startsWith("Attachments:"))).toContain("shot line.jpg");
    expect(headerLines.find((line) => line.startsWith("References:"))).toContain("多行 产物名");
    expect(sent[0]).not.toContain(notifySecret);

    // Closed task rejects human and admin agent comment writes & patches with 409 task_closed.
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/close`, { reason: "归档结束", expectedRunId: activeRunId })).status).toBe(200);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "after close" })).status).toBe(409);
    expect((await sendHuman(desk, auth, "PATCH", `/api/tasks/${taskId}/comments/${agentComment.id}`, { status: "superseded" })).status).toBe(409);
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "agent after close" }),
    })).status).toBe(409);
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments/${agentComment.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "superseded" }),
    })).status).toBe(409);
  });
});
