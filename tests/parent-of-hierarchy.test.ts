import { afterEach, describe, expect, it } from "vitest";
import type { ChildTaskProgressDto, TaskLinkDto, TaskParentRefDto } from "../shared/dto/task.js";
import { parentWouldCycle, summarizeTaskHierarchy } from "../server/domain/task-links.js";
import { blocksWouldCycle } from "../server/domain/workflow/rules.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";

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
type ErrorBody = { error: { code: string; message: string } };

async function setupDesk() {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectRes = await sendHuman(desk, auth, "POST", "/api/projects", {
    name: "父子测试项目",
    defaultConnectionId: connectionId,
    defaultCwd: desk.root,
  });
  expect(projectRes.status).toBe(201);
  const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  const tplRes = await sendHuman(desk, auth, "POST", "/api/templates", {
    name: "两段流程",
    catalogConnectionId: connectionId,
    stages: [
      {
        name: "实现",
        kind: "agent",
        position: 0,
        promptTemplate: "do work",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        autoAdvance: true,
        isolateWorkspace: false,
      },
      {
        name: "验收",
        kind: "human_only",
        position: 1,
        autoAdvance: false,
      },
    ],
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
  const tokenRes = await sendHuman(desk, auth, "POST", "/api/tokens", { name: "父子管理令牌" });
  expect(tokenRes.status).toBe(201);
  const adminToken = ((await tokenRes.json()) as { secret: string }).secret;
  const makeTask = async (title: string, extra: Record<string, unknown> = {}) => {
    const res = await sendHuman(desk, auth, "POST", "/api/tasks", { projectId, title, ...extra });
    expect(res.status).toBe(201);
    return ((await res.json()) as { task: { id: string } }).task.id;
  };
  return { desk, session, auth, projectId, templateId, adminToken, makeTask };
}

describe("parent_of direction semantics, cycle detection, and hierarchy summary", () => {
  it("supports incoming parent_of on human POST and rejects incoming relates_to or invalid direction", async () => {
    const { desk, auth, makeTask } = await setupDesk();
    const parentId = await makeTask("父任务");
    const childId = await makeTask("子任务");

    const incomingParent = await sendHuman(desk, auth, "POST", `/api/tasks/${childId}/links`, {
      targetTaskId: parentId,
      relation: "parent_of",
      direction: "incoming",
    });
    expect(incomingParent.status).toBe(201);
    const { link } = (await incomingParent.json()) as { link: TaskLinkDto };
    expect(link.sourceTaskId).toBe(parentId);
    expect(link.targetTaskId).toBe(childId);
    expect(link.relation).toBe("parent_of");
    expect(link.peer.id).toBe(parentId);

    const dupRes = await sendHuman(desk, auth, "POST", `/api/tasks/${parentId}/links`, {
      targetTaskId: childId,
      relation: "parent_of",
    });
    expect(dupRes.status).toBe(409);
    expect(((await dupRes.json()) as ErrorBody).error.code).toBe("duplicate_link");

    const badRelates = await sendHuman(desk, auth, "POST", `/api/tasks/${childId}/links`, {
      targetTaskId: parentId,
      relation: "relates_to",
      direction: "incoming",
    });
    expect(badRelates.status).toBe(400);
    const badRelatesBody = (await badRelates.json()) as ErrorBody;
    expect(badRelatesBody.error.code).toBe("bad_link_direction");
    expect(badRelatesBody.error.message).toContain("阻塞");
    expect(badRelatesBody.error.message).toContain("父子");

    const badDirEn = await sendHuman(desk, auth, "POST", `/api/tasks/${childId}/links`, {
      targetTaskId: parentId,
      relation: "parent_of",
      direction: "sideways",
    }, "en");
    expect(badDirEn.status).toBe(400);
    const badDirEnBody = (await badDirEn.json()) as ErrorBody;
    expect(badDirEnBody.error.code).toBe("bad_link_direction");
    expect(badDirEnBody.error.message).toMatch(/blocking and parent\/child/i);
  });

  it("rejects self-link, 2-node cycles, and 3-node cycles across human, admin REST, and MCP while keeping blocks isolated", async () => {
    const { desk, auth, adminToken, makeTask } = await setupDesk();
    const a = await makeTask("A");
    const b = await makeTask("B");
    const c = await makeTask("C");

    // Self-link
    expect(parentWouldCycle(desk.store, a, a)).toBe(true);
    const selfHuman = await sendHuman(desk, auth, "POST", `/api/tasks/${a}/links`, { targetTaskId: a, relation: "parent_of" });
    expect(selfHuman.status).toBe(400);
    expect(((await selfHuman.json()) as ErrorBody).error.code).toBe("self_link");

    // A parent_of B
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${a}/links`, { targetTaskId: b, relation: "parent_of" })).status).toBe(201);

    // Strict isolation: B blocks A while A parent_of B is allowed
    expect(blocksWouldCycle(desk.store, b, a)).toBe(false);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${b}/links`, { targetTaskId: a, relation: "blocks" })).status).toBe(201);

    // Reverse isolation: A blocks C and C parent_of A both allowed
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${a}/links`, { targetTaskId: c, relation: "blocks" })).status).toBe(201);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${c}/links`, { targetTaskId: a, relation: "parent_of" })).status).toBe(201);
    // Remove C -> A before testing 3-node parent cycle separately
    const caLink = desk.store.tasks.listTaskLinks(c).find((l) => l.relation === "parent_of" && l.source_task_id === c && l.target_task_id === a)!;
    desk.store.tasks.deleteTaskLink(caLink.id);

    // 2-node direct cycle: B parent_of A rejected on Human POST, Admin POST, MCP link_tasks
    const cyc2Human = await sendHuman(desk, auth, "POST", `/api/tasks/${b}/links`, { targetTaskId: a, relation: "parent_of" });
    expect(cyc2Human.status).toBe(400);
    const cyc2HumanBody = (await cyc2Human.json()) as ErrorBody;
    expect(cyc2HumanBody.error.code).toBe("link_cycle");
    expect(cyc2HumanBody.error.message).toBe("父子关联不能形成循环引用。");

    const cyc2HumanEn = await sendHuman(desk, auth, "POST", `/api/tasks/${a}/links`, { targetTaskId: b, relation: "parent_of", direction: "incoming" }, "en");
    expect(cyc2HumanEn.status).toBe(400);
    const cyc2HumanEnBody = (await cyc2HumanEn.json()) as ErrorBody;
    expect(cyc2HumanEnBody.error.code).toBe("link_cycle");
    expect(cyc2HumanEnBody.error.message).toBe("Parent/child links cannot form a cycle.");

    const cyc2Admin = await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${b}/links`, { targetTaskId: a, relation: "parent_of" });
    expect(cyc2Admin.status).toBe(400);
    expect(((await cyc2Admin.json()) as ErrorBody).error.code).toBe("link_cycle");

    const cyc2Mcp = await callMcp(desk, adminToken, "link_tasks", { taskId: b, targetTaskId: a, relation: "parent_of" });
    expect(cyc2Mcp.isError).toBe(true);
    expect(cyc2Mcp.payload.code).toBe("link_cycle");
    expect(cyc2Mcp.payload.message).toBe("Parent/child links cannot form a cycle.");

    // 3-node indirect cycle: A -> B -> C, then C -> A rejected
    expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${b}/links`, { targetTaskId: c, relation: "parent_of" })).status).toBe(201);
    expect(parentWouldCycle(desk.store, c, a)).toBe(true);
    const cyc3Admin = await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${c}/links`, { targetTaskId: a, relation: "parent_of" });
    expect(cyc3Admin.status).toBe(400);
    expect(((await cyc3Admin.json()) as ErrorBody).error.code).toBe("link_cycle");

    // PATCH existing relates_to (C -> A) to parent_of rejected on both Human and Admin
    const relRes = await sendHuman(desk, auth, "POST", `/api/tasks/${c}/links`, { targetTaskId: a, relation: "relates_to" });
    expect(relRes.status).toBe(201);
    const relId = ((await relRes.json()) as { link: TaskLinkDto }).link.id;
    const patchHuman = await sendHuman(desk, auth, "PATCH", `/api/tasks/${c}/links/${relId}`, { relation: "parent_of" });
    expect(patchHuman.status).toBe(400);
    expect(((await patchHuman.json()) as ErrorBody).error.code).toBe("link_cycle");

    const patchAdmin = await sendAgent(desk, adminToken, "PATCH", `/api/agent/v1/tasks/${c}/links/${relId}`, { relation: "parent_of" });
    expect(patchAdmin.status).toBe(400);
    expect(((await patchAdmin.json()) as ErrorBody).error.code).toBe("link_cycle");
  });

  it("clears unlockStageId on both Human and Admin PATCH when switching blocks to parent_of and omitting unlockStageId", async () => {
    const { desk, auth, templateId, adminToken, makeTask } = await setupDesk();
    const s = await makeTask("源", { templateId });
    const t = await makeTask("目标");
    bindTaskSnapshot(desk.store, s, templateId);
    const stageId = desk.store.workflow.listTaskStages(s)[0]!.id;

    // Human PATCH
    const l1Res = await sendHuman(desk, auth, "POST", `/api/tasks/${s}/links`, { targetTaskId: t, relation: "blocks", unlockStageId: stageId });
    expect(l1Res.status).toBe(201);
    const l1Id = ((await l1Res.json()) as { link: TaskLinkDto }).link.id;
    const explicitBad = await sendHuman(desk, auth, "PATCH", `/api/tasks/${s}/links/${l1Id}`, { relation: "parent_of", unlockStageId: stageId });
    expect(explicitBad.status).toBe(400);
    expect(((await explicitBad.json()) as ErrorBody).error.code).toBe("bad_unlock_stage");

    const clearHuman = await sendHuman(desk, auth, "PATCH", `/api/tasks/${s}/links/${l1Id}`, { relation: "parent_of" });
    expect(clearHuman.status).toBe(200);
    expect(((await clearHuman.json()) as { link: TaskLinkDto }).link.unlockStageId).toBeNull();

    // Admin PATCH
    const t2 = await makeTask("目标2");
    const l2Res = await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${s}/links`, { targetTaskId: t2, relation: "blocks", unlockStageId: stageId });
    expect(l2Res.status).toBe(201);
    const l2Id = ((await l2Res.json()) as { link: TaskLinkDto }).link.id;
    const clearAdmin = await sendAgent(desk, adminToken, "PATCH", `/api/agent/v1/tasks/${s}/links/${l2Id}`, { relation: "parent_of" });
    expect(clearAdmin.status).toBe(200);
    expect(((await clearAdmin.json()) as { link: TaskLinkDto }).link.unlockStageId).toBeNull();
  });

  it("summarizes parents and childProgress across detail, agent context modes, 48 KiB budget, and keeps get_linked_task one-hop isolated", async () => {
    const { desk, session, auth, templateId, adminToken, makeTask } = await setupDesk();
    const grandparent = await makeTask("祖父");
    const parent = await makeTask("父任务", { templateId });
    const parent2 = await makeTask("第二父任务");
    const childDone = await makeTask("子-已完成");
    const childInProgress = await makeTask("子-进行中");
    const childReview = await makeTask("子-待验收");
    const childBlocked = await makeTask("子-受阻");
    const childBacklog = await makeTask("子-待办");
    const childClosed = await makeTask("子-已关闭");

    const setStatus = (id: string, status: string, workflowState: string) => {
      desk.store.db.prepare("UPDATE tasks SET status = ?, workflow_state = ? WHERE id = ?").run(status, workflowState, id);
    };
    setStatus(childDone, "done", "completed");
    setStatus(childInProgress, "in_progress", "running");
    setStatus(childReview, "awaiting_review", "waiting_human");
    setStatus(childBlocked, "blocked", "blocked");
    setStatus(childBacklog, "backlog", "idle");
    setStatus(childClosed, "closed", "closed");

    // Link grandparent -> parent, parent2 -> parent
    expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${grandparent}/links`, { targetTaskId: parent, relation: "parent_of" })).status).toBe(201);
    expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${parent2}/links`, { targetTaskId: parent, relation: "parent_of" })).status).toBe(201);
    // Link parent -> 6 children
    for (const cid of [childDone, childInProgress, childReview, childBlocked, childBacklog, childClosed]) {
      expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${parent}/links`, { targetTaskId: cid, relation: "parent_of" })).status).toBe(201);
    }

    // Start parent so we get a stage run token
    bindTaskSnapshot(desk.store, parent, templateId);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${parent}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;

    // Stage token cannot mutate task_links
    const forbiddenWrite = await sendAgent(desk, runToken, "POST", `/api/agent/v1/tasks/${parent}/links`, { targetTaskId: childDone, relation: "relates_to" });
    expect(forbiddenWrite.status).toBe(403);

    const expectedProgress: ChildTaskProgressDto = {
      total: 6,
      done: 1,
      open: 4,
      closed: 1,
      byStatus: {
        backlog: 1,
        in_progress: 1,
        blocked: 1,
        awaiting_review: 1,
        done: 1,
        closed: 1,
      },
    };

    // Human detail
    const humanDetail = (await (await sendHuman(desk, auth, "GET", `/api/tasks/${parent}`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
    };
    expect(humanDetail.parents.map((p) => p.id)).toEqual([grandparent, parent2]);
    expect(humanDetail.childProgress).toEqual(expectedProgress);

    // Leaf task has null childProgress
    const leafDetail = (await (await sendHuman(desk, auth, "GET", `/api/tasks/${childDone}`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
    };
    expect(leafDetail.parents.map((p) => p.id)).toEqual([parent]);
    expect(leafDetail.childProgress).toBeNull();

    // All-closed children summary keeps closed in total and done=0
    const allClosedParent = await makeTask("全关闭父");
    const closedOnly = await makeTask("关闭子");
    setStatus(closedOnly, "closed", "closed");
    expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${allClosedParent}/links`, { targetTaskId: closedOnly, relation: "parent_of" })).status).toBe(201);
    expect(summarizeTaskHierarchy(desk.store, allClosedParent).childProgress).toEqual({
      total: 1,
      done: 0,
      open: 0,
      closed: 1,
      byStatus: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 1 },
    });

    // Agent detail
    const agentDetail = (await (await sendAgent(desk, adminToken, "GET", `/api/agent/v1/tasks/${parent}`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
    };
    expect(agentDetail.parents.map((p) => p.id)).toEqual([grandparent, parent2]);
    expect(agentDetail.childProgress).toEqual(expectedProgress);

    // get_task_context(mode: "stage") includes parents, childProgress, and link sourceTaskId/targetTaskId
    const stageCtx = (await (await sendAgent(desk, runToken, "GET", `/api/agent/v1/tasks/${parent}/context?mode=stage`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
      links: Array<{ id: string; sourceTaskId: string; targetTaskId: string; relation: string; peer: { id: string } }>;
    };
    expect(stageCtx.parents.map((p) => p.id)).toEqual([grandparent, parent2]);
    expect(stageCtx.childProgress).toEqual(expectedProgress);
    const parentLinkInStage = stageCtx.links.find((l) => l.peer.id === grandparent)!;
    expect(parentLinkInStage.sourceTaskId).toBe(grandparent);
    expect(parentLinkInStage.targetTaskId).toBe(parent);
    const childLinkInStage = stageCtx.links.find((l) => l.peer.id === childDone)!;
    expect(childLinkInStage.sourceTaskId).toBe(parent);
    expect(childLinkInStage.targetTaskId).toBe(childDone);

    // get_task_context(default & full)
    const defaultCtx = (await (await sendAgent(desk, runToken, "GET", `/api/agent/v1/tasks/${parent}/context`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
    };
    expect(defaultCtx.parents.map((p) => p.id)).toEqual([grandparent, parent2]);
    expect(defaultCtx.childProgress).toEqual(expectedProgress);

    const fullCtx = (await (await sendAgent(desk, runToken, "GET", `/api/agent/v1/tasks/${parent}/context?mode=full`)).json()) as {
      parents: TaskParentRefDto[];
      childProgress: ChildTaskProgressDto | null;
    };
    expect(fullCtx.parents.map((p) => p.id)).toEqual([grandparent, parent2]);
    expect(fullCtx.childProgress).toEqual(expectedProgress);

    // One-hop isolation: child reading parent via get_linked_task must NOT see grandparent or sibling progress
    const childStage = await makeTask("子运行", { templateId });
    expect((await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${parent}/links`, { targetTaskId: childStage, relation: "parent_of" })).status).toBe(201);
    bindTaskSnapshot(desk.store, childStage, templateId);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${childStage}/start`, {})).status).toBe(200);
    const childRunToken = session.creates[1]!.options.env!.FOLIO_TOKEN!;
    const linked = await callMcp(desk, childRunToken, "get_linked_task", { linkedTaskId: parent });
    expect(linked.isError).toBe(false);
    expect("parents" in linked.payload).toBe(false);
    expect("childProgress" in linked.payload).toBe(false);
    const linkedFull = await callMcp(desk, childRunToken, "get_linked_task", { linkedTaskId: parent, mode: "full" });
    expect(linkedFull.isError).toBe(false);
    expect("parents" in linkedFull.payload).toBe(false);
    expect("childProgress" in linkedFull.payload).toBe(false);
  });

  it("trims parents before compact mode to stay within the 48 KiB default context budget", async () => {
    const { desk, auth, adminToken, makeTask } = await setupDesk();
    const target = await makeTask("大父任务");
    // Attach many parents with long titles to push context over 48 KiB
    const longTitle = "超长父任务标题".repeat(18);
    for (let i = 0; i < 120; i += 1) {
      const p = await makeTask(`${i}-${longTitle}`);
      desk.store.tasks.insertTaskLink({
        id: `lnk_big_${i}`,
        source_task_id: p,
        target_task_id: target,
        relation: "parent_of",
        unlock_stage_id: null,
        created_by: "test",
        created_at: new Date(Date.now() + i).toISOString(),
      });
    }
    const res = await sendAgent(desk, adminToken, "GET", `/api/agent/v1/tasks/${target}/context`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(48 * 1024);
    const parsed = JSON.parse(raw) as { parents: unknown[]; childProgress: unknown; contextMeta: { truncated: boolean } };
    expect(parsed.parents).toEqual([]);
    expect(parsed.childProgress).toBeNull();
    expect(parsed.contextMeta.truncated).toBe(true);
    void auth;
  });
});

async function connect(desk: OpenedFolio, auth: Auth): Promise<string> {
  const created = await sendHuman(desk, auth, "POST", "/api/connections", { name: "parent-of-test-host", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await sendHuman(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function sendHuman(desk: OpenedFolio, auth: Auth, method: string, path: string, body?: Record<string, unknown>, language?: "zh-CN" | "en") {
  return desk.app.request(`http://localhost${path}`, authed(auth, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(language ? { "x-folio-language": language } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
}

async function sendAgent(desk: OpenedFolio, token: string, method: string, path: string, body?: Record<string, unknown>) {
  return desk.app.request(`http://localhost${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  const text = body.result?.content?.[0]?.text ?? "{}";
  return { isError: Boolean(body.result?.isError), payload: JSON.parse(text) as Record<string, unknown> };
}
