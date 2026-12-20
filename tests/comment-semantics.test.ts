import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import {
  authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login,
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
type CommentView = {
  id: string; seq: number; ref: string; kind: string; status: string | null; scope: string; scopeStageId: string | null;
  summary: string; body: string; items: Array<{ id: string; status: string; resolvedByCommentId: string | null; resolvedBy: string | null }>;
  parentCommentId: string | null; targetItemId: string | null; resolvedBy: string | null; resolvedByCommentId: string | null;
  supersededByCommentId: string | null; actorType: string; actorName: string;
};

describe("comment semantics migration and sequence", () => {
  it("backfills legacy comments in stable order and never reuses deleted sequence numbers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-comment-migrate-"));
    try {
      const file = path.join(root, "desk.sqlite");
      let store = new FolioStore(file);
      const now = "2025-01-01T00:00:00.000Z";
      store.tasks.insertProject({ id: "prj_m", name: "迁移", summary: "", created_at: now, updated_at: now });
      store.tasks.insertTask({
        id: "tsk_m", project_id: "prj_m", title: "旧评论", description: "", status: "backlog",
        owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
        next_action: "", acceptance_criteria: "", created_at: now, updated_at: now,
      });
      const insert = store.db.prepare(
        `INSERT INTO comments(id, task_id, stage_run_id, actor_type, actor_name, body, created_at)
         VALUES (?, 'tsk_m', NULL, 'human', 'Owner', ?, ?)`,
      );
      insert.run("cmt_a", "later first row", "2025-01-01T00:02:00.000Z");
      insert.run("cmt_b", "earliest", "2025-01-01T00:01:00.000Z");
      insert.run("cmt_c", "tie later row", "2025-01-01T00:02:00.000Z");
      store.db.prepare("UPDATE tasks SET next_comment_seq = 1 WHERE id = 'tsk_m'").run();
      store.close();

      store = new FolioStore(file);
      const seq = (id: string) => store.collaboration.getComment(id)?.seq;
      expect([seq("cmt_b"), seq("cmt_a"), seq("cmt_c")]).toEqual([1, 2, 3]);
      expect(store.tasks.getTask("tsk_m")?.next_comment_seq).toBe(4);
      store.close();

      store = new FolioStore(file);
      expect([seq("cmt_b"), seq("cmt_a"), seq("cmt_c")]).toEqual([1, 2, 3]);
      expect(store.tasks.getTask("tsk_m")?.next_comment_seq).toBe(4);
      store.collaboration.insertComment({
        id: "cmt_d", task_id: "tsk_m", stage_run_id: null, actor_type: "human", actor_name: "Owner",
        body: "new", created_at: "2025-01-02T00:00:00.000Z",
      });
      expect(store.collaboration.getComment("cmt_d")?.seq).toBe(4);
      // Simulate a historically deleted row from before comments became append-only.
      store.db.prepare("DELETE FROM comments WHERE id = ?").run("cmt_d");
      store.collaboration.insertComment({
        id: "cmt_e", task_id: "tsk_m", stage_run_id: null, actor_type: "human", actor_name: "Owner",
        body: "after delete", created_at: "2025-01-03T00:00:00.000Z",
      });
      expect(store.collaboration.getComment("cmt_e")?.seq).toBe(5);
      store.close();
    } finally {
      await cleanup(root);
    }
  });
});

describe("human comment semantics and follow-up lifecycle", () => {
  it("supports summaries, semantic kinds, items, follow-ups, resolution, reopening, supersede and non-reused refs", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "评论语义");
    const taskId = await createTask(desk, auth, projectId, "人工评论闭环");
    const base = `/api/tasks/${taskId}`;

    const first = await sendJson(desk, auth, "POST", `${base}/comments`, { body: "# 结论\n长正文需要折叠显示", kind: "decision" });
    expect(first.status).toBe(201);
    const decision = (await first.json() as { comment: CommentView }).comment;
    expect(decision).toMatchObject({
      seq: 1, ref: "#C1", kind: "decision", status: null, scope: "task", scopeStageId: null,
      summary: "结论", items: [], parentCommentId: null, targetItemId: null,
    });

    const second = await sendJson(desk, auth, "POST", `${base}/comments`, {
      body: "请补测试并调整文案",
      kind: "change_request",
      items: [{ text: "补测试", kind: "question" }, { text: "改文案", kind: "change_request" }],
    });
    expect(second.status).toBe(201);
    const change = (await second.json() as { comment: CommentView }).comment;
    expect(change).toMatchObject({ seq: 2, ref: "#C2", kind: "change_request", status: "open" });
    expect(change.items.map((item) => [item.id, item.status])).toEqual([["1", "open"], ["2", "open"]]);

    const follow = await sendJson(desk, auth, "POST", `${base}/comments`, {
      body: "已补测试", kind: "note", parentCommentId: change.id, targetItemId: "1",
      resolves: [{ commentId: change.id, itemId: "1" }],
    });
    expect(follow.status).toBe(201);
    const followComment = (await follow.json() as { comment: CommentView }).comment;
    expect(followComment).toMatchObject({ seq: 3, parentCommentId: change.id, targetItemId: "1" });

    const detail = await getDetail(desk, auth, taskId);
    const resolvedChange = detail.comments.find((comment) => comment.id === change.id)!;
    expect(resolvedChange.items[0]).toMatchObject({ id: "1", status: "addressed", resolvedByCommentId: followComment.id, resolvedBy: followComment.actorName });
    expect(resolvedChange.items[1]).toMatchObject({ id: "2", status: "open" });
    expect(detail.comments.find((comment) => comment.id === followComment.id)?.status).toBeNull();
    expect(detail.activity.some((entry) => entry.kind === "comment_item_addressed")).toBe(true);

    const addressed = await sendJson(desk, auth, "PATCH", `${base}/comments/${change.id}`, {
      status: "addressed", resolvedByCommentId: followComment.id,
    });
    expect(addressed.status).toBe(200);
    expect((await addressed.json() as { comment: CommentView }).comment).toMatchObject({
      status: "addressed", resolvedBy: followComment.actorName, resolvedByCommentId: followComment.id,
    });
    const reopened = await sendJson(desk, auth, "PATCH", `${base}/comments/${change.id}`, { status: "open" });
    expect((await reopened.json() as { comment: CommentView }).comment).toMatchObject({
      status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null,
    });

    const itemUpdate = await sendJson(desk, auth, "PATCH", `${base}/comments/${change.id}`, {
      itemUpdates: [{ itemId: "2", status: "addressed" }, { itemId: "1", status: "open" }],
      resolvedByCommentId: followComment.id,
    });
    expect(itemUpdate.status).toBe(200);
    const updatedItems = (await itemUpdate.json() as { comment: CommentView }).comment.items;
    expect(updatedItems).toMatchObject([
      { id: "1", status: "open", resolvedByCommentId: null },
      { id: "2", status: "addressed", resolvedByCommentId: followComment.id },
    ]);

    const replacement = await sendJson(desk, auth, "POST", `${base}/comments`, {
      body: "改为方案 B", kind: "decision", supersedesCommentId: decision.id,
    });
    expect(replacement.status).toBe(201);
    const newDecision = (await replacement.json() as { comment: CommentView }).comment;
    expect(newDecision.seq).toBe(4);
    const afterSupersede = await getDetail(desk, auth, taskId);
    const oldDecision = afterSupersede.comments.find((comment) => comment.id === decision.id)!;
    expect(oldDecision).toMatchObject({ status: "superseded", supersededByCommentId: newDecision.id });
    expect(afterSupersede.activity.some((entry) => entry.kind === "comment_superseded" && entry.body.includes(newDecision.ref))).toBe(true);
    const reactivated = await sendJson(desk, auth, "PATCH", `${base}/comments/${decision.id}`, { status: null });
    expect(reactivated.status).toBe(200);
    expect((await reactivated.json() as { comment: CommentView }).comment).toMatchObject({
      status: null, supersededByCommentId: null,
    });
    expect((await sendJson(desk, auth, "PATCH", `${base}/comments/${decision.id}`, {
      status: "superseded", supersededByCommentId: newDecision.id,
    })).status).toBe(200);

    const scopeBad = await sendJson(desk, auth, "PATCH", `${base}/comments/${change.id}`, { scope: "stage", scopeStageId: "not_a_stage" });
    expect(scopeBad.status).toBe(400);
    expect((await scopeBad.json() as { error: { code: string; message: string } }).error).toMatchObject({
      code: "bad_field",
      message: "已落地的评论仅允许更新跟进或替代状态，不能修改内容或删除。",
    });

    const deleteDenied = await sendJson(desk, auth, "DELETE", `${base}/comments/${newDecision.id}`, undefined);
    expect(deleteDenied.status).toBe(403);
    expect((await deleteDenied.json() as { error: { code: string } }).error.code).toBe("forbidden");
    expect((await getDetail(desk, auth, taskId)).comments.some((comment) => comment.id === newDecision.id)).toBe(true);
    const afterDelete = await sendJson(desk, auth, "POST", `${base}/comments`, { body: "追加新评论" });
    expect((await afterDelete.json() as { comment: CommentView }).comment).toMatchObject({ seq: 5, ref: "#C5" });

    const badKind = await sendJson(desk, auth, "POST", `${base}/comments`, { body: "x", kind: "evidence" });
    expect(badKind.status).toBe(400);
    const tooLong = await sendJson(desk, auth, "POST", `${base}/comments`, { body: "x", summary: "长".repeat(201) });
    expect(tooLong.status).toBe(400);
  });
});

describe("agent comment semantics, idempotency and soft gate", () => {
  it("supports scoped stage writes, idempotent replay, resolve/supersede, update_comment_status and auth boundaries", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await createProject(desk, auth, "代理评论", connectionId);
    const templateId = await createTemplate(desk, auth, ["实现", "复核"]);
    const taskId = await createTask(desk, auth, projectId, "代理评论闭环", templateId);
    expect((await sendJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const runId = session.creates[0]!.options.env!.FOLIO_STAGE_RUN_ID!;
    const stageId = desk.store.runs.getStageRun(runId)!.task_stage_id;
    const admin = await issueToken(desk, auth, "评论管理员");
    const agentBase = `/api/agent/v1/tasks/${taskId}/comments`;

    const post = (token: string, body: unknown) => sendRaw(desk, token, "POST", agentBase, body);
    const patch = (token: string, id: string, body: unknown) => sendRaw(desk, token, "PATCH", `${agentBase}/${id}`, body);

    const decisionRes = await post(runToken, {
      body: "阶段决定：先做缓存", kind: "decision", scope: "stage", idempotencyKey: "idem-decision",
    });
    expect(decisionRes.status).toBe(201);
    const decision = (await decisionRes.json() as { comment: CommentView }).comment;
    expect(decision).toMatchObject({ kind: "decision", scope: "stage", scopeStageId: stageId });
    const replayRes = await post(runToken, {
      body: "阶段决定：先做缓存", kind: "decision", scope: "stage", idempotencyKey: "idem-decision",
    });
    expect(replayRes.status).toBe(200);
    const replayed = (await replayRes.json() as { comment: CommentView }).comment;
    expect(replayed.id).toBe(decision.id);
    expect(replayed.seq).toBe(decision.seq);
    expect(await commentCount(desk, taskId)).toBe(1);

    const openRes = await post(runToken, {
      body: "请确认两个点", kind: "change_request", scope: "stage", items: [{ text: "点一", kind: "question" }, { text: "点二" }],
    });
    const openComment = (await openRes.json() as { comment: CommentView }).comment;
    const resolveRes = await post(runToken, {
      body: "点一已处理", kind: "note", scope: "stage",
      resolves: [{ commentId: openComment.id, itemId: "1" }],
    });
    const resolver = (await resolveRes.json() as { comment: CommentView }).comment;
    let comments = (await getDetail(desk, auth, taskId)).comments;
    expect(comments.find((item) => item.id === openComment.id)?.items[0]).toMatchObject({
      id: "1", status: "addressed", resolvedByCommentId: resolver.id,
    });
    expect(comments.find((item) => item.id === openComment.id)?.items[1].status).toBe("open");

    const reopenedItem = await patch(runToken, openComment.id, { itemUpdates: [{ itemId: "1", status: "open" }] });
    expect(reopenedItem.status).toBe(200);
    expect((await reopenedItem.json() as { comment: CommentView }).comment.items[0].status).toBe("open");

    const mcpResolve = await rpc(desk, runToken, "tools/call", {
      name: "update_comment_status",
      arguments: { commentId: openComment.id, itemUpdates: [{ itemId: "1", status: "addressed" }], resolvedByCommentId: resolver.id },
    });
    expect(mcpResolve.body.result?.isError).not.toBe(true);
    expect(commentFromRpc(mcpResolve.body).items[0]).toMatchObject({ id: "1", status: "addressed", resolvedByCommentId: resolver.id });

    const addressedComment = await patch(runToken, openComment.id, { status: "addressed", resolvedByCommentId: resolver.id });
    expect(addressedComment.status).toBe(200);
    expect((await addressedComment.json() as { comment: CommentView }).comment).toMatchObject({
      status: "addressed", resolvedBy: resolver.actorName, resolvedByCommentId: resolver.id,
    });

    const newDecisionRes = await post(admin, {
      body: "管理员新决定", kind: "decision", supersedesCommentId: decision.id,
    });
    const newDecision = (await newDecisionRes.json() as { comment: CommentView }).comment;
    comments = (await getDetail(desk, auth, taskId)).comments;
    expect(comments.find((item) => item.id === decision.id)).toMatchObject({
      status: "superseded", supersededByCommentId: newDecision.id,
    });

    const noteSupersedeDenied = await patch(runToken, resolver.id, { status: "superseded", supersededByCommentId: newDecision.id });
    expect(noteSupersedeDenied.status).toBe(400);
    expect((await noteSupersedeDenied.json() as { error: { code: string; message: string } }).error).toMatchObject({
      code: "bad_field",
      message: "Only decision comments can be superseded.",
    });
    const noteSupersedeByRefDenied = await patch(runToken, resolver.id, { supersededByCommentId: newDecision.id });
    expect(noteSupersedeByRefDenied.status).toBe(400);
    expect((await noteSupersedeByRefDenied.json() as { error: { code: string; message: string } }).error).toMatchObject({
      code: "bad_field",
      message: "Only decision comments can be superseded.",
    });

    const thirdDecisionRes = await post(admin, { body: "管理员最终决定", kind: "decision" });
    const thirdDecision = (await thirdDecisionRes.json() as { comment: CommentView }).comment;
    const supersedeByStatus = await patch(runToken, newDecision.id, { status: "superseded", supersededByCommentId: thirdDecision.id });
    expect(supersedeByStatus.status).toBe(200);
    expect((await supersedeByStatus.json() as { comment: CommentView }).comment).toMatchObject({
      status: "superseded", supersededByCommentId: thirdDecision.id,
    });

    expect((await patch(runToken, openComment.id, { body: "不允许改正文" })).status).toBe(400);
    const mcpBody = await rpc(desk, runToken, "tools/call", {
      name: "update_comment_status", arguments: { commentId: openComment.id, body: "不允许" },
    });
    expect(mcpBody.body.result?.isError).toBe(true);
    expect(toolErrorCode(mcpBody.body)).toBe("bad_field");
    expect((await sendRaw(desk, runToken, "DELETE", `${agentBase}/${openComment.id}`, undefined)).status).toBe(403);
    expect((await patch(runToken, openComment.id, { status: "bogus" })).status).toBe(400);
    expect((await post(runToken, { body: "x", kind: "evidence" })).status).toBe(400);

    const otherProject = await createProject(desk, auth, "另一个");
    const otherTask = await createTask(desk, auth, otherProject, "另一个任务");
    expect((await sendRaw(desk, runToken, "POST", `/api/agent/v1/tasks/${otherTask}/comments`, { body: "x" })).status).toBe(403);
    expect((await sendRaw(desk, runToken, "PATCH", `/api/agent/v1/tasks/${otherTask}/comments/${openComment.id}`, { status: "open" })).status).toBe(403);

    const activeComment = newDecision;
    desk.store.auth.revokeRunTokens(runId, new Date().toISOString());
    expect((await patch(runToken, activeComment.id, { status: "open" })).status).toBe(401);
    const revokedMcp = await rpc(desk, runToken, "tools/call", {
      name: "update_comment_status", arguments: { commentId: activeComment.id, status: "open" },
    });
    expect(revokedMcp.status).toBe(401);

    const deliver = await sendRaw(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: runId, summary: "仍存在未闭环项也允许交付",
    });
    expect(deliver.status).toBe(200);

    const unstaged = await createTask(desk, auth, projectId, "无流程任务");
    const question = await sendJson(desk, auth, "POST", `/api/tasks/${unstaged}/comments`, { body: "仍未回答的问题", kind: "question" });
    expect(question.status).toBe(201);
    expect((await sendJson(desk, auth, "PATCH", `/api/tasks/${unstaged}`, { status: "awaiting_review" })).status).toBe(200);
    const accept = await sendJson(desk, auth, "POST", `/api/tasks/${unstaged}/accept`, {});
    expect(accept.status).toBe(200);
  });
});

describe("semantic context selection and comment filters", () => {
  it("injects only scoped decisions and open follow-ups, bounds long history, trims default context by priority and filters comments", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await createProject(desk, auth, "语义裁剪", connectionId);
    const templateId = await createTemplate(desk, auth, ["当前阶段", "后续阶段"]);
    const taskId = await createTask(desk, auth, projectId, "上下文裁剪", templateId);
    const admin = await issueToken(desk, auth, "上下文管理员");
    const stageMarker = "启动提示词绝不能内联的评论标记";
    const preStart = await addAgentComment(desk, admin, taskId, { body: `${stageMarker} 未闭环提问`, kind: "question", summary: "启动前未闭环提问" });
    expect(preStart.status).toBe(201);
    const preStartComment = (await preStart.json() as { comment: CommentView }).comment;
    expect((await sendJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const prompt = session.creates[0]!.options.prompt!;
    expect(prompt).not.toContain(stageMarker);
    const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const stages = desk.store.workflow.listTaskStages(taskId);
    const currentStageId = stages[0]!.id;
    const otherStageId = stages[1]!.id;

    const oldDecision = (await (await addAgentComment(desk, admin, taskId, { body: "旧决定", kind: "decision", summary: "旧决定" })).json() as { comment: CommentView }).comment;
    const activeDecision = (await (await addAgentComment(desk, admin, taskId, {
      body: "新决定正文不应整段注入".repeat(40), kind: "decision", summary: "当前有效决定摘要", supersedesCommentId: oldDecision.id,
    })).json() as { comment: CommentView }).comment;
    expect(activeDecision).toBeTruthy();
    for (let i = 0; i < 11; i += 1) {
      expect((await addAgentComment(desk, admin, taskId, {
        body: `有效决定 ${i}`, kind: "decision", summary: `决定摘要 ${i}`,
      })).status).toBe(201);
    }
    const addressed = (await (await addAgentComment(desk, admin, taskId, { body: "已解决问题", kind: "question", summary: "已解决问题" })).json() as { comment: CommentView }).comment;
    await sendRaw(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}/comments/${addressed.id}`, { status: "addressed" });
    const openTask = (await (await addAgentComment(desk, admin, taskId, { body: "整单未闭环", kind: "question", summary: "整单未闭环" })).json() as { comment: CommentView }).comment;
    const openCurrent = (await (await addAgentComment(desk, admin, taskId, {
      body: "当前阶段未闭环", kind: "change_request", scope: "stage", scopeStageId: currentStageId, summary: "当前阶段未闭环",
    })).json() as { comment: CommentView }).comment;
    const openOther = (await (await addAgentComment(desk, admin, taskId, {
      body: "其他阶段未闭环", kind: "question", scope: "stage", scopeStageId: otherStageId, summary: "其他阶段未闭环",
    })).json() as { comment: CommentView }).comment;
    const itemComment = (await (await addAgentComment(desk, admin, taskId, {
      body: "条目评论", kind: "review", summary: "条目评论",
      items: [{ text: "开放的条目", kind: "question" }, { text: "已关闭条目", kind: "change_request" }],
    })).json() as { comment: CommentView }).comment;
    await sendRaw(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}/comments/${itemComment.id}`, {
      itemUpdates: [{ itemId: "2", status: "addressed" }],
    });
    const extraOpenIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await addAgentComment(desk, admin, taskId, { body: `附加未闭环 ${i}`, kind: "question", summary: `附加 ${i}` });
      extraOpenIds.push((await res.json() as { comment: CommentView }).comment.id);
    }
    const longHistory = "长历史不应内联。".repeat(200);
    for (let i = 0; i < 100; i += 1) {
      desk.store.collaboration.insertComment({
        id: `cmt_history_${i}`, task_id: taskId, stage_run_id: null, actor_type: "human", actor_name: "Owner",
        body: longHistory, created_at: `2025-02-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }

    const stageResponse = await sendRaw(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`, undefined);
    expect(stageResponse.status).toBe(200);
    const stageText = await stageResponse.text();
    expect(Buffer.byteLength(stageText)).toBeLessThan(40 * 1024);
    expect(stageText).not.toContain(longHistory.slice(0, 40));
    expect(stageText).not.toContain("新决定正文不应整段注入".repeat(5));
    const stageContext = JSON.parse(stageText) as {
      commentContext: {
        openCount: number; activeDecisions: Array<{ id: string; ref: string; summary: string }>;
        openFollowUps: Array<{ id: string; ref: string; itemId: string | null; kind: string; summary: string; parentRef: string | null }>;
        omittedDecisions: number; omittedOpenFollowUps: number; note: string;
      };
    };
    // openCount: pre-start question + openTask + openCurrent + open item + 12 extra open = 16.
    expect(stageContext.commentContext.openCount).toBe(16);
    expect(stageContext.commentContext.activeDecisions).toHaveLength(10);
    expect(stageContext.commentContext.omittedDecisions).toBe(2);
    expect(stageContext.commentContext.activeDecisions.every((item) => item.ref.startsWith("#C"))).toBe(true);
    expect(stageContext.commentContext.activeDecisions.some((item) => item.id === oldDecision.id)).toBe(false);
    expect(stageContext.commentContext.activeDecisions.every((item) => item.summary.length <= 200)).toBe(true);
    expect(stageContext.commentContext.openFollowUps).toHaveLength(15);
    expect(stageContext.commentContext.omittedOpenFollowUps).toBe(1);
    const itemFollowUp = stageContext.commentContext.openFollowUps.find((item) => item.id === itemComment.id);
    expect(itemFollowUp).toMatchObject({
      itemId: "1", kind: "question", ref: `${itemComment.ref}.1`, parentRef: itemComment.ref, summary: "开放的条目",
    });
    expect(stageContext.commentContext.openFollowUps.some((item) => item.id === addressed.id)).toBe(false);
    expect(stageContext.commentContext.openFollowUps.some((item) => item.id === openOther.id)).toBe(false);
    expect(stageContext.commentContext.openFollowUps.some((item) => item.id === openCurrent.id)).toBe(true);
    expect(stageContext.commentContext.openFollowUps.some((item) => item.id === openTask.id)).toBe(true);
    expect(stageContext.commentContext.note).not.toMatch(/MCP folio|\/api\/agent\/v1\/|deliver_stage|reject_stage|get_task_comments|get_stage_runs/);

    const filterBase = `/api/agent/v1/tasks/${taskId}/comments`;
    const filteredRes = await sendRaw(desk, admin, "GET", `${filterBase}?kind=question&status=open&scope=task&onlyOpen=true&limit=100`, undefined);
    expect(filteredRes.status).toBe(200);
    const filtered = await filteredRes.json() as { comments: CommentView[]; total: number };
    const expectedOpenTaskIds = new Set([preStartComment.id, openTask.id, ...extraOpenIds]);
    expect(filtered.comments.map((item) => item.id).sort()).toEqual([...expectedOpenTaskIds].sort());
    expect(filtered.total).toBe(14);
    const mcpFiltered = await rpc(desk, admin, "tools/call", {
      name: "get_task_comments", arguments: { taskId, kind: "question", status: "open", scope: "task", onlyOpen: true, limit: 100 },
    });
    expect(mcpFiltered.body.result?.isError).not.toBe(true);
    expect((toolPayload(mcpFiltered.body).comments as CommentView[]).map((item) => item.id).sort()).toEqual([...expectedOpenTaskIds].sort());
    for (const query of ["kind=", "kind=evidence", "status=", "status=none", "scope=", "scope=project", "onlyOpen=", "onlyOpen=maybe"]) {
      expect((await sendRaw(desk, admin, "GET", `${filterBase}?${query}`, undefined)).status).toBe(400);
    }

    // Default 48 KiB context keeps open and active decision comments even when long plain history dominates.
    const task2 = await createTask(desk, auth, projectId, "默认视图裁剪", templateId);
    for (let i = 0; i < 30; i += 1) {
      desk.store.collaboration.insertComment({
        id: `cmt_plain_${i}`, task_id: task2, stage_run_id: null, actor_type: "human", actor_name: "Owner",
        body: `普通历史 ${i} ` + "x".repeat(3000), created_at: new Date(Date.UTC(2025, 2, 1, 0, i)).toISOString(),
      });
    }
    desk.store.collaboration.insertComment({
      id: "cmt_keep_open", task_id: task2, stage_run_id: null, actor_type: "human", actor_name: "Owner",
      body: "保留未闭环", created_at: "2025-01-01T00:00:00.000Z", kind: "question", status: "open",
    });
    desk.store.collaboration.insertComment({
      id: "cmt_keep_decision", task_id: task2, stage_run_id: null, actor_type: "human", actor_name: "Owner",
      body: "保留有效决定", created_at: "2025-01-01T00:01:00.000Z", kind: "decision", status: null,
    });
    const defaultRes = await sendRaw(desk, admin, "GET", `/api/agent/v1/tasks/${task2}/context`, undefined);
    expect(defaultRes.status).toBe(200);
    const defaultText = await defaultRes.text();
    expect(Buffer.byteLength(defaultText)).toBeLessThanOrEqual(48 * 1024);
    const defaultBody = JSON.parse(defaultText) as { comments: CommentView[]; contextMeta: { truncated: boolean } };
    expect(defaultBody.comments.map((item) => item.id)).toEqual(expect.arrayContaining(["cmt_keep_open", "cmt_keep_decision"]));
    expect(defaultBody.contextMeta.truncated).toBe(true);
  });
});

async function addAgentComment(desk: OpenedFolio, token: string, taskId: string, body: unknown): Promise<Response> {
  return sendRaw(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/comments`, body);
}

async function sendJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}

async function sendRaw(desk: OpenedFolio, token: string, method: string, pathname: string, body: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function getDetail(desk: OpenedFolio, auth: Auth, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{ comments: CommentView[]; activity: Array<{ kind: string; body: string }> }>;
}

async function commentCount(desk: OpenedFolio, taskId: string): Promise<number> {
  return desk.store.collaboration.listComments(taskId).length;
}

async function createProject(desk: OpenedFolio, auth: Auth, name: string, connectionId?: string): Promise<string> {
  const response = await sendJson(desk, auth, "POST", "/api/projects", {
    name, ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}), maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function createTemplate(desk: OpenedFolio, auth: Auth, names: string[]): Promise<string> {
  const response = await sendJson(desk, auth, "POST", "/api/templates", {
    name: `模板-${names[0]}`,
    stages: names.map((name, index) => ({
      name, kind: "agent", position: index, promptTemplate: `${name}角色`,
      modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      autoAdvance: true, isolateWorkspace: false,
    })),
    catalogConnectionId: catalogConnectionFor(desk.store),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function createTask(desk: OpenedFolio, auth: Auth, projectId: string, title: string, templateId?: string): Promise<string> {
  const response = await sendJson(desk, auth, "POST", "/api/tasks", {
    projectId, title, description: "评论语义任务", acceptanceCriteria: "可验收", ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function connect(desk: OpenedFolio, auth: Auth): Promise<string> {
  const created = await sendJson(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await sendJson(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function issueToken(desk: OpenedFolio, auth: Auth, name: string): Promise<string> {
  const response = await sendJson(desk, auth, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return { status: response.status, body };
}

function toolPayload(body: { result?: { content?: Array<{ text?: string }> } }): Record<string, unknown> {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

function commentFromRpc(body: { result?: { content?: Array<{ text?: string }> } }): CommentView {
  return (toolPayload(body) as { comment: CommentView }).comment;
}

function toolErrorCode(body: { result?: { content?: Array<{ text?: string }> } }): string {
  return (toolPayload(body) as { code: string }).code;
}

