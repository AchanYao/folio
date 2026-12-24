import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InboxItemDto } from "@shared/dto/inbox.js";
import type { ReviewBriefDetailDto, ReviewBriefSummaryDto } from "@shared/dto/review-brief.js";
import { buildInbox } from "../server/domain/inbox.js";
import { buildOutboundEventEnvelope } from "../server/domain/outbound-webhooks-payload.js";
import { SHARE_HEADER } from "@shared/share-link.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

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

async function uploadAttachment(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  taskId: string,
  filename: string,
  content: string | Uint8Array,
  mimeType: string,
): Promise<{ id: string; filename: string; mimeType: string; sizeBytes: number; createdAt: string }> {
  const form = new FormData();
  const payload = typeof content === "string"
    ? new Blob([content], { type: mimeType })
    : new Blob([new Uint8Array(content)], { type: mimeType });
  form.set("file", payload, filename);
  const res = await desk.app.request(`http://localhost/api/tasks/${encodeURIComponent(taskId)}/attachments`, {
    method: "POST",
    headers: {
      cookie: auth.cookie,
      "x-desk-csrf": auth.csrf,
      origin: "http://localhost",
    },
    body: form,
  });
  expect(res.status).toBe(201);
  const json = await res.json() as {
    attachment: { id: string; filename: string; mimeType: string; sizeBytes: number; createdAt: string };
  };
  return json.attachment;
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
  expect(body.error).toBeUndefined();
  return {
    isError: Boolean(body.result?.isError),
    payload: JSON.parse(body.result!.content![0]!.text) as Record<string, unknown>,
  };
}

async function setupEnv(stages: Array<Record<string, unknown>>) {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const projRes = await humanJson(desk, auth, "POST", "/api/projects", {
    name: "BriefAttachments",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  });
  expect(projRes.status).toBe(201);
  const { project } = await projRes.json() as { project: { id: string } };
  const tplRes = await humanJson(desk, auth, "POST", "/api/templates", {
    name: "Attachment Brief Flow",
    catalogConnectionId: connectionId,
    stages,
  });
  expect(tplRes.status).toBe(201);
  const { template } = await tplRes.json() as { template: { id: string } };
  const tokRes = await humanJson(desk, auth, "POST", "/api/tokens", { name: "Plugin Admin" });
  expect(tokRes.status).toBe(201);
  const { secret: adminToken } = await tokRes.json() as { secret: string };

  const createTask = async (title: string) => {
    const res = await humanJson(desk, auth, "POST", "/api/tasks", { title, projectId: project.id, templateId: template.id });
    expect(res.status).toBe(201);
    const { task } = await res.json() as { task: { id: string } };
    return task.id;
  };

  const startTask = async (taskId: string) => {
    bindTaskSnapshot(desk.store, taskId, template.id);
    const res = await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    expect(res.status, await res.clone().text()).toBe(200);
    const detail = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}`)).json() as {
      task: { currentRunId: string; currentStageId: string };
    };
    return detail.task;
  };

  return { desk, auth, connectionId, projectId: project.id, templateId: template.id, adminToken, createTask, startTask };
}

describe("review brief attachments", () => {
  it("supports idempotent migration, NULL compatibility, ordered dedup, revision immutability, deleted tolerance, and discovery", async () => {
    const env = await setupEnv([
      { name: "Design", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
      { name: "Impl", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
    ]);
    const { desk, auth, adminToken, createTask, startTask } = env;

    // Health and meta declare reviewBriefAttachments capability
    const health = await (await desk.app.request("http://localhost/health")).json() as {
      capabilities?: Record<string, unknown>;
    };
    expect(health.capabilities).toMatchObject({
      reviewBriefs: 1,
      adminAccept: true,
      reviewBriefAttachments: 1,
    });
    const meta = await (await desk.app.request("http://localhost/api/meta")).json() as {
      capabilities?: Record<string, unknown>;
    };
    expect(meta.capabilities).toMatchObject({
      reviewBriefs: 1,
      adminAccept: true,
      reviewBriefAttachments: 1,
    });

    // Re-opening SQLite database is idempotent and leaves foreign_key_check clean
    const dbPath = path.join(desk.root, "desk.sqlite");
    const reopened = new FolioStore(dbPath);
    try {
      const cols = reopened.db.pragma("table_info(task_review_brief_revisions)") as Array<{ name: string }>;
      expect(cols.some((col) => col.name === "attachment_ids_json")).toBe(true);
      expect(reopened.db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      reopened.close();
    }

    const taskId = await createTask("Brief with attachments");
    const otherTaskId = await createTask("Other task");
    const started = await startTask(taskId);
    const attHtml = await uploadAttachment(desk, auth, taskId, "proto.html", "<!doctype html><p>hi</p>", "text/html");
    const attPng = await uploadAttachment(desk, auth, taskId, "shot.png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "image/png");
    const attPdf = await uploadAttachment(desk, auth, taskId, "spec.pdf", "%PDF-1.4\n", "application/pdf");
    const otherAtt = await uploadAttachment(desk, auth, otherTaskId, "secret.png", new Uint8Array([1, 2, 3, 4]), "image/png");

    // Link another task to verify get_linked_task zero leakage
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${otherTaskId}/links`, {
      targetTaskId: taskId,
      relation: "relates_to",
    })).status).toBe(201);

    // Reject invalid shapes, >20 items, nonexistent, and cross-task attachmentIds
    const badInputs: Array<{ attachmentIds: unknown; expectedMessagePart: string }> = [
      { attachmentIds: "not-an-array", expectedMessagePart: "Invalid review brief attachmentIds" },
      { attachmentIds: [123], expectedMessagePart: "Invalid review brief attachmentIds" },
      { attachmentIds: ["   "], expectedMessagePart: "Invalid review brief attachmentIds" },
      { attachmentIds: ["a".repeat(121)], expectedMessagePart: "Invalid review brief attachmentIds" },
      { attachmentIds: Array.from({ length: 21 }, (_, idx) => `att_${idx}`), expectedMessagePart: "Invalid review brief attachmentIds" },
      { attachmentIds: ["att_missing_123"], expectedMessagePart: "do not exist or do not belong to this task" },
      { attachmentIds: [otherAtt.id], expectedMessagePart: "do not exist or do not belong to this task" },
    ];
    for (const bad of badInputs) {
      const res = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
        stageRunId: started.currentRunId,
        bottomLine: "Bad attachments test",
        sections: [{ id: "s1", heading: "Summary", body: "Details" }],
        approvalEffect: "complete_stage",
        attachmentIds: bad.attachmentIds,
      });
      expect(res.status).toBe(400);
      const errBody = await res.json() as { error: { code: string; message: string } };
      expect(errBody.error.code).toBe("bad_field");
      expect(errBody.error.message).toContain(bad.expectedMessagePart);
    }

    // Submit v1 with ordered deduped attachments (html, png, duplicate html, pdf)
    const submitV1 = await mcpCall(desk, adminToken, "submit_review_brief", {
      taskId,
      stageRunId: started.currentRunId,
      bottomLine: "Design v1 ready for visual sign-off",
      sections: [{ id: "s1", heading: "Overview", body: "Review prototype and screenshot." }],
      approvalEffect: "complete_stage",
      attachmentIds: [attHtml.id, attPng.id, ` ${attHtml.id} `, attPdf.id],
    });
    expect(submitV1.isError).toBe(false);
    const briefV1 = submitV1.payload.brief as ReviewBriefDetailDto;
    expect(briefV1.attachmentCount).toBe(3);
    expect(briefV1.revision.attachmentIds).toEqual([attHtml.id, attPng.id, attPdf.id]);
    expect(briefV1.revision.attachments).toEqual([
      { id: attHtml.id, filename: "proto.html", mimeType: "text/html", sizeBytes: attHtml.sizeBytes, createdAt: attHtml.createdAt },
      { id: attPng.id, filename: "shot.png", mimeType: "image/png", sizeBytes: attPng.sizeBytes, createdAt: attPng.createdAt },
      { id: attPdf.id, filename: "spec.pdf", mimeType: "application/pdf", sizeBytes: attPdf.sizeBytes, createdAt: attPdf.createdAt },
    ]);
    // Verify no internal storage metadata leaks
    for (const att of briefV1.revision.attachments) {
      expect(att).not.toHaveProperty("storageBackend");
      expect(att).not.toHaveProperty("storageKey");
    }

    // Verify human and agent endpoints agree
    const humanDetail = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}`)).json() as {
      activeBrief: ReviewBriefDetailDto;
      briefs: ReviewBriefSummaryDto[];
    };
    const agentDetail = await (await agentJson(desk, adminToken, "GET", `/api/agent/v1/tasks/${taskId}`)).json() as {
      activeBrief: ReviewBriefDetailDto;
      briefs: ReviewBriefSummaryDto[];
    };
    expect(humanDetail.activeBrief.revision.attachmentIds).toEqual([attHtml.id, attPng.id, attPdf.id]);
    expect(agentDetail.activeBrief.revision.attachments).toEqual(briefV1.revision.attachments);
    expect(humanDetail.briefs[0]?.attachmentCount).toBe(3);
    expect(agentDetail.briefs[0]?.attachmentCount).toBe(3);

    // Verify inbox batch path and single-row fallback agree on attachmentCount
    const agentInbox = await (await agentJson(desk, adminToken, "GET", "/api/agent/v1/inbox")).json() as {
      items: InboxItemDto[];
    };
    const batchItem = agentInbox.items.find((item) => item.taskId === taskId);
    expect(batchItem?.briefSummary?.attachmentCount).toBe(3);

    const storeWithoutInbox = Object.create(desk.store) as typeof desk.store;
    Object.defineProperty(storeWithoutInbox, "inbox", { value: undefined });
    const fallbackItems = buildInbox(storeWithoutInbox, "zh-CN");
    const fallbackItem = fallbackItems.find((item) => item.taskId === taskId);
    expect(fallbackItem?.briefSummary?.attachmentCount).toBe(3);

    // Verify get_task_context(mode: "stage") returns bounded attachmentCount only
    const stageCtx = await mcpCall(desk, adminToken, "get_task_context", { taskId, mode: "stage" });
    expect(stageCtx.isError).toBe(false);
    const ctxBrief = stageCtx.payload.reviewBrief as Record<string, unknown>;
    expect(ctxBrief.attachmentCount).toBe(3);
    expect(ctxBrief).not.toHaveProperty("attachments");
    expect(ctxBrief).not.toHaveProperty("attachmentIds");

    // Verify share, webhook, and linked task zero leakage
    const shareCreate = await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/shares`, {
      preset: "1h",
      includeComments: true,
      includeWorkflow: true,
    });
    expect(shareCreate.status).toBe(201);
    const shareToken = ((await shareCreate.json()) as { token: string }).token;
    const shareRes = await desk.app.request("http://localhost/api/share", {
      headers: { [SHARE_HEADER]: shareToken },
    });
    expect(shareRes.status).toBe(200);
    const shareRaw = await shareRes.text();
    expect(shareRaw).not.toContain(briefV1.id);
    expect(shareRaw).not.toContain(attHtml.id);
    expect(shareRaw).not.toContain("proto.html");

    const webhookPayload = JSON.stringify(buildOutboundEventEnvelope(
      desk.store,
      "del_1",
      {
        id: "wh_1",
        name: "Test",
        url_origin: "https://example.com",
        has_url_path_or_query: 1,
        event_types_json: '["inbox.entered"]',
        project_id: null,
        activated_after_seq: 0,
        config_generation: 1,
        version: 1,
        dropped_count: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: "evt_1",
        seq: 1,
        type: "inbox.entered",
        taskId,
        projectId: env.projectId,
        stageId: started.currentStageId,
        stageRunId: started.currentRunId,
        at: new Date().toISOString(),
        payload: { reason: "awaiting_review", briefId: briefV1.id, attachmentIds: [attHtml.id] },
      },
      "inbox.entered",
      [],
    ));
    expect(webhookPayload).not.toContain(briefV1.id);
    expect(webhookPayload).not.toContain(attHtml.id);

    const linkedCtx = await mcpCall(desk, adminToken, "get_linked_task", { taskId: otherTaskId, linkedTaskId: taskId });
    expect(linkedCtx.isError).toBe(false);
    expect(linkedCtx.payload).not.toHaveProperty("reviewBrief");
    expect(linkedCtx.payload).not.toHaveProperty("activeBrief");
    expect(linkedCtx.payload).not.toHaveProperty("briefs");
    const linkedRaw = JSON.stringify(linkedCtx.payload);
    expect(linkedRaw).not.toContain(briefV1.id);
    expect(linkedRaw).not.toContain("Design v1 ready for visual sign-off");

    // Delete one attachment; historical read preserves ID in attachmentIds without fabricating metadata
    expect((await humanJson(desk, auth, "DELETE", `/api/tasks/${taskId}/attachments/${attPdf.id}`)).status).toBe(200);
    const afterDelete = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}/briefs/${briefV1.id}?rev=1`)).json() as {
      brief: ReviewBriefDetailDto;
    };
    expect(afterDelete.brief.revision.attachmentIds).toEqual([attHtml.id, attPng.id, attPdf.id]);
    expect(afterDelete.brief.revision.attachments.map((item) => item.id)).toEqual([attHtml.id, attPng.id]);
    expect(afterDelete.brief.attachmentCount).toBe(3);

    // Submit v2 omitting attachmentIds -> must NOT inherit v1 attachments
    const submitV2 = await mcpCall(desk, adminToken, "submit_review_brief", {
      taskId,
      stageRunId: started.currentRunId,
      bottomLine: "Design v2 text only",
      sections: [{ id: "s1", heading: "Overview", body: "No attachments in v2." }],
      approvalEffect: "complete_stage",
    });
    expect(submitV2.isError).toBe(false);
    const briefV2 = submitV2.payload.brief as ReviewBriefDetailDto;
    expect(briefV2.latestRev).toBe(2);
    expect(briefV2.attachmentCount).toBe(0);
    expect(briefV2.revision.attachmentIds).toEqual([]);
    expect(briefV2.revision.attachments).toEqual([]);
    expect(briefV2.revisions.find((r) => r.rev === 1)?.attachmentCount).toBe(3);
    expect(briefV2.revisions.find((r) => r.rev === 2)?.attachmentCount).toBe(0);

    // Verify NULL attachment_ids_json reads as []
    desk.store.db.prepare("UPDATE task_review_brief_revisions SET attachment_ids_json = NULL WHERE brief_id = ? AND rev = 2").run(briefV1.id);
    const nullCheck = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}/briefs/${briefV1.id}?rev=2`)).json() as {
      brief: ReviewBriefDetailDto;
    };
    expect(nullCheck.brief.revision.attachmentIds).toEqual([]);
    expect(nullCheck.brief.revision.attachments).toEqual([]);

    // Switching back to rev=1 restores v1 attachmentIds and still-existing attachments
    const rev1Again = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}/briefs/${briefV1.id}?rev=1`)).json() as {
      brief: ReviewBriefDetailDto;
    };
    expect(rev1Again.brief.revision.attachmentIds).toEqual([attHtml.id, attPng.id, attPdf.id]);
    expect(rev1Again.brief.revision.attachments.map((a) => a.id)).toEqual([attHtml.id, attPng.id]);
  });

  it("supports attachmentIds on deliver_stage.brief and enforces 20-item limit and task ownership in tx", async () => {
    const env = await setupEnv([
      { name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
    ]);
    const { desk, auth, adminToken, createTask, startTask } = env;

    const taskId = await createTask("Informational brief with 20 attachments");
    const otherTaskId = await createTask("Unrelated task");
    const started = await startTask(taskId);

    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const att = await uploadAttachment(desk, auth, taskId, `img-${i}.txt`, `body-${i}`, "text/plain");
      ids.push(att.id);
    }
    const otherAtt = await uploadAttachment(desk, auth, otherTaskId, "cross.txt", "nope", "text/plain");

    // Cross-task attachment rejected on deliver_stage.brief
    const crossRes = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: started.currentRunId,
      summary: "Deliver",
      brief: {
        bottomLine: "Should fail cross-task",
        sections: [{ heading: "H", body: "B" }],
        attachmentIds: [otherAtt.id],
      },
    });
    expect(crossRes.status).toBe(400);
    const crossBody = await crossRes.json() as { error: { code: string; message: string } };
    expect(crossBody.error.code).toBe("bad_field");
    expect(crossBody.error.message).toContain("do not exist or do not belong to this task");

    // 20 valid attachments succeed
    const okRes = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: started.currentRunId,
      summary: "Deliver with 20 attachments",
      brief: {
        bottomLine: "Done with 20 files",
        sections: [{ heading: "Summary", body: "All attached." }],
        attachmentIds: ids,
      },
    });
    expect(okRes.status).toBe(200);

    const briefRes = await humanJson(desk, auth, "GET", `/api/tasks/${taskId}/briefs`);
    expect(briefRes.status).toBe(200);
    const { briefs } = await briefRes.json() as { briefs: ReviewBriefSummaryDto[] };
    expect(briefs).toHaveLength(1);
    expect(briefs[0]?.status).toBe("informational");
    expect(briefs[0]?.attachmentCount).toBe(20);

    const detail = await (await humanJson(desk, auth, "GET", `/api/tasks/${taskId}/briefs/${briefs[0]!.id}`)).json() as {
      brief: ReviewBriefDetailDto;
    };
    expect(detail.brief.revision.attachmentIds).toEqual(ids);
    expect(detail.brief.revision.attachments).toHaveLength(20);
  });
});
