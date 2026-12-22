import { afterEach, describe, expect, it } from "vitest";
import { isTaskLinkDuplicate } from "../server/domain/task-links.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

describe("workflow human API", () => {
  const opened: Array<{ root: string; close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (opened.length) {
      const item = opened.pop();
      if (!item) break;
      await item.close();
      await cleanup(item.root);
    }
  });

  it("snapshots template stages onto a task and keeps that copy when the template changes", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "文档流程",
        description: "写文档",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [
          {
            name: "起草",
            kind: "agent",
            promptTemplate: "先写草稿",
            position: 0,
            autoAdvance: true,
            modelCandidates: [
              { provider: "omp/viate/grok-4.7", modeId: "full", thinkingOptionId: "high" },
              { provider: "codex/gpt-6.1-sol" },
            ],
          },
          { name: "定稿", kind: "human_only", promptTemplate: "人来收", position: 1, autoAdvance: false },
        ],
      }),
    }));
    expect(created.status).toBe(201);
    const template = (await created.json()).template as {
      id: string;
      version: number;
      stages: Array<{ name: string; kind: string; provider: string | null; modeId: string | null; modelCandidates: Array<{ provider: string }> }>;
    };
    expect(template.stages.map((stage) => stage.kind)).toEqual(["agent", "human_only"]);
    expect(template.stages[0]?.provider).toBe("omp/viate/grok-4.7");
    expect(template.stages[0]?.modeId).toBe("full");
    expect(template.stages[0]?.modelCandidates.map((item) => item.provider)).toEqual(["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);

    const providerOnly = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "单模型",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" }],
      }),
    }));
    expect(providerOnly.status).toBe(201);
    const providerBody = await providerOnly.json();
    expect(providerBody.template.stages[0].modelCandidates).toEqual([
      { provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" },
    ]);
    expect(providerBody.template.stages[0].provider).toBe("omp/cursor/grok-4.7");

    const badKind = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "坏模板",
        stages: [{ name: "一步", kind: "robot", position: 0 }],
      }),
    }));
    expect(badKind.status).toBe(400);

    const badPosition = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "跳号",
        stages: [
          { name: "一", kind: "agent", position: 0 },
          { name: "三", kind: "agent", position: 2 },
        ],
      }),
    }));
    expect(badPosition.status).toBe(400);

    const project = await jsonRequest(desk, auth, "/api/projects", {
      name: "文档项目",
      defaultTemplateId: template.id,
      defaultCwd: "/work/docs",
    });
    expect(project.status).toBe(201);
    const projectId = (await project.json()).project.id as string;

    const inherited = await jsonRequest(desk, auth, "/api/tasks", { projectId, title: "写说明" });
    expect(inherited.status).toBe(201);
    const inheritedBody = await inherited.json();
    bindTaskSnapshot(desk.store, inheritedBody.task.id, template.id);
    const inheritedTask = (await (await desk.app.request(`http://localhost/api/tasks/${inheritedBody.task.id}`, authed(auth))).json()).task;
    expect(inheritedTask.templateId).toBe(template.id);
    expect(inheritedTask.workflowState).toBe("idle");
    expect(inheritedTask.currentStageId).toBeNull();

    const patched = await desk.app.request(`http://localhost/api/templates/${template.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({
        version: template.version,
        name: "文档流程 v2",
        stages: [{ name: "只剩审阅", kind: "human_only", position: 0, promptTemplate: "改过了" }],
      }),
    }));
    expect(patched.status).toBe(200);
    const detail = await desk.app.request(`http://localhost/api/tasks/${inheritedBody.task.id}`, authed(auth));
    const detailBody = await detail.json();
    expect(detailBody.stages.map((stage: { name: string; promptTemplate: string }) => stage.name)).toEqual(["起草", "定稿"]);
    expect(detailBody.stages[0].promptTemplate).toBe("先写草稿");
    expect(detailBody.stages[0].modelCandidates.map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(detailBody.runs).toEqual([]);
    expect(detailBody.comments).toEqual([]);
    expect(detailBody.attachments).toEqual([]);
    expect(detailBody.links).toEqual([]);

    const fresh = await jsonRequest(desk, auth, "/api/tasks", { projectId, title: "再写一版" });
    const freshBody = await fresh.json();
    bindTaskSnapshot(desk.store, freshBody.task.id, template.id);
    const freshDetail = await (await desk.app.request(`http://localhost/api/tasks/${freshBody.task.id}`, authed(auth))).json();
    expect(freshDetail.stages.map((stage: { name: string }) => stage.name)).toEqual(["只剩审阅"]);

    const seeded = await desk.app.request("http://localhost/api/templates/seed-defaults", authed(auth, { method: "POST" }));
    expect(seeded.status).toBe(201);
    const seededAgain = await desk.app.request("http://localhost/api/templates/seed-defaults", authed(auth, { method: "POST" }));
    expect(seededAgain.status).toBe(200);
    const seededBody = await seeded.json();
    const seededAgainBody = await seededAgain.json();
    expect(seededAgainBody.template.id).toBe(seededBody.template.id);
    expect(seededAgainBody.created).toBe(false);
    expect(seededBody.template.stages[0].modelCandidates[0].provider).toBe("omp/viate/gpt-6.2-sol");
    expect(seededBody.template.stages[2].modelCandidates.map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "omp/cursor/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(seededBody.template.stages[4].modelCandidates).toEqual([]);
  });
  it("requires a human session for templates, comments, links, and project defaults", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const anonymous = await desk.app.request("http://localhost/api/templates");
    expect(anonymous.status).toBe(401);
    const noCsrf = await desk.app.request("http://localhost/api/templates", {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ name: "无令牌" }),
    });
    expect(noCsrf.status).toBe(403);

    const projectA = await (await jsonRequest(desk, auth, "/api/projects", { name: "代码" })).json();
    const projectB = await (await jsonRequest(desk, auth, "/api/projects", { name: "文档" })).json();
    const taskA = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: projectA.project.id, title: "实现接口" })).json();
    const taskB = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: projectB.project.id, title: "写接口说明" })).json();

    const comment = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/comments`, { body: "口径先对齐" });
    expect(comment.status).toBe(201);
    const commentBody = await comment.json();
    expect(commentBody.comment.body).toBe("口径先对齐");
    expect(commentBody.comment.actorType).toBe("human");

    const selfLink = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskA.task.id,
      relation: "relates_to",
    });
    expect(selfLink.status).toBe(400);
    const missing = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: "tsk_missing",
      relation: "blocks",
    });
    expect(missing.status).toBe(404);
    const badRelation = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "depends_on",
    });
    expect(badRelation.status).toBe(400);

    const linked = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "blocks",
    });
    expect(linked.status).toBe(201);
    const link = (await linked.json()).link;
    expect(link.relation).toBe("blocks");
    expect(link.peer).toMatchObject({
      id: taskB.task.id,
      title: "写接口说明",
      projectId: projectB.project.id,
      projectName: "文档",
      status: "backlog",
      workflowState: "idle",
      currentStageName: null,
    });
    const duplicate = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "blocks",
    });
    expect(duplicate.status).toBe(409);

    const fromOther = await (await desk.app.request(`http://localhost/api/tasks/${taskB.task.id}`, authed(auth))).json();
    expect(fromOther.links).toHaveLength(1);
    expect(fromOther.links[0].peer.title).toBe("实现接口");
    expect(fromOther.comments).toEqual([]);
    expect(fromOther.links[0].id).toBe(link.id);

    const removedComment = await desk.app.request(
      `http://localhost/api/tasks/${taskA.task.id}/comments/${commentBody.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedComment.status).toBe(403);
    const removedLink = await desk.app.request(
      `http://localhost/api/tasks/${taskA.task.id}/links/${link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedLink.status).toBe(200);
    const after = await (await desk.app.request(`http://localhost/api/tasks/${taskA.task.id}`, authed(auth))).json();
    expect(after.comments.map((item: { id: string }) => item.id)).toEqual([commentBody.comment.id]);
    expect(after.links).toEqual([]);

    const cleared = await desk.app.request(`http://localhost/api/projects/${projectA.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: projectA.project.version, defaultCwd: "", defaultTemplateId: null }),
    }));
    expect(cleared.status).toBe(200);
    const clearedBody = await cleared.json();
    expect(clearedBody.project.defaultCwd).toBe("");
    expect(clearedBody.project.defaultTemplateId).toBeNull();
  });
  it("keeps task creation working after the default template is deleted", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const template = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "会删",
      description: "说明",
      stages: [{ name: "只此一步", kind: "human_only", position: 0 }],
    })).json();
    const project = await (await jsonRequest(desk, auth, "/api/projects", {
      name: "默认模板项目",
      defaultTemplateId: template.template.id,
    })).json();
    const first = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "先有快照" });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    bindTaskSnapshot(desk.store, firstBody.task.id, template.template.id);
    const before = await (await desk.app.request(`http://localhost/api/tasks/${firstBody.task.id}`, authed(auth))).json();
    expect(before.stages).toHaveLength(1);
    const removed = await desk.app.request(`http://localhost/api/templates/${template.template.id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    const again = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "删模板之后" });
    expect(again.status).toBe(201);
    expect((await again.json()).task.templateId).toBeNull();
    const after = await (await desk.app.request(`http://localhost/api/tasks/${firstBody.task.id}`, authed(auth))).json();
    expect(after.stages.map((stage: { name: string }) => stage.name)).toEqual(["只此一步"]);
    expect(after.task.templateId).toBe(template.template.id);
    const projectAfter = await (await desk.app.request(`http://localhost/api/projects`, authed(auth))).json();
    expect(projectAfter.projects.find((item: { id: string }) => item.id === project.project.id).defaultTemplateId).toBeNull();
    // A dangling default left by old data is not resolved or rewritten by creation.
    desk.store.db.prepare("UPDATE projects SET default_template_id = ? WHERE id = ?").run("tpl_missing", project.project.id);
    const dangling = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "悬空默认" });
    expect(dangling.status).toBe(201);
    const danglingTask = (await dangling.json()).task;
    expect(danglingTask.templateId).toBeNull();
    const start = await jsonRequest(desk, auth, `/api/tasks/${danglingTask.id}/start`, {});
    expect(start.status).toBe(400);
    expect(await start.json()).toMatchObject({ error: { code: "bad_template" } });
    expect(desk.store.workflow.listTaskStages(danglingTask.id)).toEqual([]);
  });
  it("rejects an invalid template update without writing any of it", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "原名",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "别动" }],
    })).json();
    const before = created.template;
    const patched = await desk.app.request(`http://localhost/api/templates/${before.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: before.version, name: "新名字", description: "新说明", stages: [] }),
    }));
    expect(patched.status).toBe(400);
    const after = await (await desk.app.request(`http://localhost/api/templates/${before.id}`, authed(auth))).json();
    expect(after.template.name).toBe("原名");
    expect(after.template.description).toBe("原说明");
    expect(after.template.updatedAt).toBe(before.updatedAt);
    expect(after.template.stages.map((stage: { name: string; promptTemplate: string }) => [stage.name, stage.promptTemplate])).toEqual([["原阶段", "别动"]]);
  });
  it("refuses empty stage lists and will not bind an empty template", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const omitted = await jsonRequest(desk, auth, "/api/templates", { name: "没阶段" });
    expect(omitted.status).toBe(400);
    const empty = await jsonRequest(desk, auth, "/api/templates", { name: "空列表", stages: [] });
    expect(empty.status).toBe(400);
    const now = new Date().toISOString();
    desk.store.templates.insertWorkflowTemplate({
      id: "tpl_empty",
      name: "空模板",
      description: "",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    });
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "空默认" })).json();
    const bound = await desk.app.request(`http://localhost/api/projects/${project.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: project.project.version, defaultTemplateId: "tpl_empty" }),
    }));
    expect(bound.status).toBe(400);
    const created = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "不能用空模板", templateId: "tpl_empty" });
    expect(created.status).toBe(400);
  });
  it("updates comments and links and rejects another task's ids", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "甲" })).json();
    const otherProject = await (await jsonRequest(desk, auth, "/api/projects", { name: "乙" })).json();
    const task = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "主任务" })).json();
    const peer = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: otherProject.project.id, title: "对端" })).json();
    const stranger = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: otherProject.project.id, title: "无关" })).json();
    const comment = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/comments`, { body: "原文" })).json();
    for (const payload of [
      { body: "改过" },
      { body: "  " },
      { summary: "新摘要" },
      { kind: "decision" },
      { scope: "stage" },
      {},
    ]) {
      const rejected = await desk.app.request(
        `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
        authed(auth, { method: "PATCH", body: JSON.stringify(payload) }),
      );
      expect(rejected.status).toBe(400);
      expect((await rejected.json() as { error: { code: string } }).error.code).toBe("bad_field");
    }
    const deniedDelete = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(deniedDelete.status).toBe(403);
    expect((await deniedDelete.json() as { error: { code: string } }).error.code).toBe("forbidden");
    const detail = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(detail.comments.find((item: { id: string }) => item.id === comment.comment.id)?.body).toBe("原文");
    expect(detail.activity.some((item: { kind: string }) => item.kind === "comment_updated")).toBe(false);
    const crossComment = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ body: "越权" }) }),
    );
    expect(crossComment.status).toBe(404);
    const crossDelete = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossDelete.status).toBe(404);

    const linked = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, {
      targetTaskId: peer.task.id,
      relation: "relates_to",
    })).json();
    const changed = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ relation: "blocks" }) }),
    );
    expect(changed.status).toBe(200);
    expect((await changed.json()).link.relation).toBe("blocks");
    await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, { targetTaskId: peer.task.id, relation: "relates_to" });
    const duplicate = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ relation: "relates_to" }) }),
    );
    expect(duplicate.status).toBe(409);
    const crossLink = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossLink.status).toBe(404);

    const uploaded = await desk.app.request(`http://localhost/api/tasks/${task.task.id}/attachments`, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "x-desk-csrf": auth.csrf },
      body: fileForm(Buffer.from("x"), "x.txt"),
    });
    expect(uploaded.status).toBe(201);
    const attachmentId = (await uploaded.json()).attachment.id as string;
    const crossFile = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/attachments/${attachmentId}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossFile.status).toBe(404);
  });
  it("rejects prototype keys, non-booleans, bad JSON, and oversized candidate lists", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const kind = await jsonRequest(desk, auth, "/api/templates", {
      name: "原型",
      stages: [{ name: "一步", kind: "constructor", position: 0 }],
    });
    expect(kind.status).toBe(400);
    const flag = await jsonRequest(desk, auth, "/api/templates", {
      name: "布尔",
      stages: [{ name: "一步", kind: "human_only", position: 0, autoAdvance: "yes" }],
    });
    expect(flag.status).toBe(400);
    const tooMany = await jsonRequest(desk, auth, "/api/templates", {
      name: "太多候选",
      stages: [{
        name: "一步",
        kind: "agent",
        position: 0,
        modelCandidates: Array.from({ length: 17 }, (_item, index) => ({ provider: `codex/m${index}` })),
      }],
    });
    expect(tooMany.status).toBe(400);
    const badJson = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: "{",
    }));
    expect(badJson.status).toBe(400);
    const arrayBody = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: "[]",
    }));
    expect(arrayBody.status).toBe(400);
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "约束" })).json();
    const left = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "左" })).json();
    const right = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "右" })).json();
    let checkError: unknown;
    try {
      desk.store.tasks.insertTaskLink({
        id: "lnk_bad",
        source_task_id: left.task.id,
        target_task_id: right.task.id,
        relation: "nope" as "blocks",
        unlock_stage_id: null,
        created_by: "负责人",
        created_at: new Date().toISOString(),
      });
    } catch (error) {
      checkError = error;
    }
    expect(isTaskLinkDuplicate(checkError)).toBe(false);
    const now = new Date().toISOString();
    desk.store.tasks.insertTaskLink({
      id: "lnk_ok",
      source_task_id: left.task.id,
      target_task_id: right.task.id,
      relation: "blocks",
      unlock_stage_id: null,
      created_by: "负责人",
      created_at: now,
    });
    let uniqueError: unknown;
    try {
      desk.store.tasks.insertTaskLink({
        id: "lnk_dup",
        source_task_id: left.task.id,
        target_task_id: right.task.id,
        relation: "blocks",
        unlock_stage_id: null,
        created_by: "负责人",
        created_at: now,
      });
    } catch (error) {
      uniqueError = error;
    }
    expect(isTaskLinkDuplicate(uniqueError)).toBe(true);
  });
  it("does not resurrect a template when a rename races a delete, and rolls back a failed stage write", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "会被删",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "留下" }],
    })).json();
    const id = created.template.id as string;
    const before = await (await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth))).json();
    const racing = gatedJson({ version: created.template.version, name: "复活" });
    const patching = desk.app.request(`http://localhost/api/templates/${id}`, authed(auth, {
      method: "PATCH",
      body: racing.body,
      duplex: "half",
    } as RequestInit));
    await racing.opened;
    const removed = await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    racing.release();
    const patched = await patching;
    expect(patched.status).toBe(404);
    const gone = await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth));
    expect(gone.status).toBe(404);

    const again = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "要回滚",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "留下" }],
    })).json();
    const templateId = again.template.id as string;
    const stamp = again.template.updatedAt as string;
    expect(() => desk.store.templates.updateWorkflowTemplate(templateId, {
      name: "不该留下",
      description: "不该留下",
      updated_at: "2099-01-01T00:00:00.000Z",
      stages: [{
        position: 0,
        name: "坏阶段",
        kind: "nope" as "human_only",
        prompt_template: "",
        connection_id: null,
        cwd: null,
        provider: null,
        mode_id: null,
        thinking_option_id: null,
        model_candidates_json: "[]",
        isolate_workspace: 0,
        delay_seconds: null,
        wait_until: null,
        wait_until_time: null,
        wait_timezone: null,
        auto_advance: 1,
        default_reject_position: null,
        allow_agent_edit_task: 0,
        allow_agent_edit_future_stages: 0,
      }],
    })).toThrow();
    const after = await (await desk.app.request(`http://localhost/api/templates/${templateId}`, authed(auth))).json();
    expect(after.template.name).toBe("要回滚");
    expect(after.template.description).toBe("原说明");
    expect(after.template.updatedAt).toBe(stamp);
    expect(after.template.stages.map((stage: { name: string; promptTemplate: string }) => [stage.name, stage.promptTemplate])).toEqual([["原阶段", "留下"]]);
    expect(before.template.name).toBe("会被删");
  });
  it("does not write a deleted template id back onto a project, or a deleted comment and link", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const template = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "默认",
      stages: [{ name: "一步", kind: "human_only", position: 0 }],
    })).json();
    const project = await (await jsonRequest(desk, auth, "/api/projects", {
      name: "原项目",
      defaultTemplateId: template.template.id,
    })).json();
    const task = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "主任务" })).json();
    const peer = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "对端" })).json();
    const comment = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/comments`, { body: "原文" })).json();
    const link = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, {
      targetTaskId: peer.task.id,
      relation: "relates_to",
    })).json();

    const renaming = gatedJson({ version: project.project.version, name: "新项目名" });
    const projectPatch = desk.app.request(`http://localhost/api/projects/${project.project.id}`, authed(auth, {
      method: "PATCH",
      body: renaming.body,
      duplex: "half",
    } as RequestInit));
    await renaming.opened;
    const removedTemplate = await desk.app.request(
      `http://localhost/api/templates/${template.template.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedTemplate.status).toBe(200);
    renaming.release();
    const renamed = await projectPatch;
    expect(renamed.status).toBe(409);
    expect(desk.store.tasks.getProject(project.project.id)).toMatchObject({
      name: "原项目",
      default_template_id: null,
      version: 1,
    });
    const retried = await desk.app.request(`http://localhost/api/projects/${project.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: 1, name: "新项目名" }),
    }));
    expect(retried.status).toBe(200);
    const projectAfter = await retried.json();
    expect(projectAfter.project.name).toBe("新项目名");
    expect(projectAfter.project.defaultTemplateId).toBeNull();

    const editing = gatedJson({ body: "不该写下" });
    const commentPatch = desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: editing.body, duplex: "half" } as RequestInit),
    );
    await editing.opened;
    const removedComment = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedComment.status).toBe(403);
    editing.release();
    const edited = await commentPatch;
    expect(edited.status).toBe(400);
    const detail = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(detail.comments.map((item: { id: string; body: string }) => [item.id, item.body])).toEqual([[comment.comment.id, "原文"]]);
    expect(detail.activity.some((item: { kind: string }) => item.kind === "comment_updated")).toBe(false);

    const relinking = gatedJson({ relation: "blocks" });
    const linkPatch = desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${link.link.id}`,
      authed(auth, { method: "PATCH", body: relinking.body, duplex: "half" } as RequestInit),
    );
    await relinking.opened;
    const removedLink = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${link.link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedLink.status).toBe(200);
    relinking.release();
    const relinked = await linkPatch;
    expect(relinked.status).toBe(404);
    const after = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(after.links).toEqual([]);
  });

  async function jsonRequest(
    desk: { app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response } },
    auth: { cookie: string; csrf: string },
    pathname: string,
    body: unknown,
  ): Promise<Response> {
    return desk.app.request(`http://localhost${pathname}`, authed(auth, {
      method: "POST",
      body: JSON.stringify(body),
    }));
  }

  function fileForm(body: Buffer, filename: string): FormData {
    const form = new FormData();
    const bytes = new Uint8Array(body.byteLength);
    bytes.set(body);
    form.set("file", new File([bytes], filename, { type: "text/plain" }));
    return form;
  }

  function gatedJson(payload: unknown): { body: ReadableStream<Uint8Array>; release: () => void; opened: Promise<void> } {
    let release: () => void = () => {};
    let markOpened: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      markOpened = resolve;
    });
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        markOpened();
        await gate;
        controller.enqueue(bytes);
        controller.close();
      },
    });
    return { body, release, opened };
  }
});
