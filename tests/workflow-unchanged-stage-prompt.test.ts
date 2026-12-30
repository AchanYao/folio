import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { FolioStore } from "../server/store/index.js";
import { openFolio } from "../server/open.js";
import { authed, boot, cleanup, login, withStoredVersion } from "./helpers.js";

const opened: Awaited<ReturnType<typeof boot>>[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human", name: "Owner" } as const;
const ROLE = "角色 <原文> & \"引号\"\n第二行";
const STAGE_FIRST_READ = 'First read this task\'s compact stage context from Folio (get_task_context, mode: "stage"), then follow its instructions to complete the current stage.';

function startupLead(taskId: string, title: string): string {
  return `Task ID: ${taskId}\nTitle: ${title}\n\n${STAGE_FIRST_READ}`;
}

function reusePrompt(stageName: string, attempt: number, runId: string, inject: boolean): string {
  const header = `The task has re-entered "${stageName}" (attempt ${attempt}). Continue in this session and redo the stage using the latest task details and send-back feedback. Current run ID: ${runId}.`
    + (inject ? " When calling Folio tools, omit stageRunId to use the run bound to the current token. Do not pass the old FOLIO_STAGE_RUN_ID." : "");
  return `${header}\n\n${STAGE_FIRST_READ}`;
}

function stageInstructions(prompt: string): string {
  return `<stage-instructions>\n${prompt}\n</stage-instructions>`;
}

function latestConfirmation(store: FolioStore, taskId: string, agentId?: string): {
  prompt: string;
  stage_prompt_delivery: string | null;
  task_body_hash: string | null;
} | null {
  const row = (agentId
    ? store.db.prepare("SELECT prompt, stage_prompt_delivery, task_body_hash FROM stage_prompt_confirmations WHERE task_id = ? AND agent_id = ? ORDER BY id DESC LIMIT 1").get(taskId, agentId)
    : store.db.prepare("SELECT prompt, stage_prompt_delivery, task_body_hash FROM stage_prompt_confirmations WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(taskId)) as
    | { prompt: string; stage_prompt_delivery: string | null; task_body_hash: string | null }
    | undefined;
  return row ?? null;
}

function confirmationCount(store: FolioStore, taskId: string): number {
  const row = store.db.prepare("SELECT COUNT(*) AS n FROM stage_prompt_confirmations WHERE task_id = ?").get(taskId) as { n: number };
  return row.n;
}

function sqliteVariableLimit(store: FolioStore): number {
  const rows = store.db.prepare("PRAGMA compile_options").all() as { compile_options: string }[];
  const found = rows.map((row) => row.compile_options).find((option) => option.startsWith("MAX_VARIABLE_NUMBER="));
  return found ? Number(found.slice("MAX_VARIABLE_NUMBER=".length)) : 32766;
}

async function setup(prompt: string, extra: { reuse?: boolean; stages?: object[]; candidates?: string[]; now?: () => Date } = {}) {
  const desk = await boot(extra.now ? { now: extra.now } : undefined);
  opened.push(desk);
  const { app, store, session, engine } = desk;
  const auth = await login(app, desk.passphrase);
  session.holdWaits = true;
  const request = (apiPath: string, method: string, body?: unknown) => {
    const payload = withStoredVersion(store, method, `/api${apiPath}`, body);
    return app.request(`http://localhost/api${apiPath}`,
      authed(auth, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }));
  };
  const { connection } = await (await request("/connections", "POST", { name: "Fake", url: "ws://127.0.0.1:9/ws" })).json();
  const connectionId = connection.id as string;
  expect((await request(`/connections/${connectionId}/watch`, "POST", {})).status).toBe(200);
  const stage = {
    name: "执行", kind: "agent", provider: extra.candidates?.[0] ?? "codex/gpt", promptTemplate: prompt,
    ...(extra.candidates ? { modelCandidates: extra.candidates.map((provider) => ({ provider })) } : {}),
  };
  const { template } = await (await request("/templates", "POST", {
    name: "复用", catalogConnectionId: connectionId, reuseStageAgent: extra.reuse !== false,
    stages: extra.stages ?? [stage],
  })).json() as { template: { id: string; stages: Array<Record<string, unknown>> } };
  const { project } = await (await request("/projects", "POST", { name: "复用", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  const { task } = await (await request("/tasks", "POST", { title: "原任务", projectId: project.id, templateId: template.id })).json();
  const id = task.id as string;
  await engine.startWorkflow(id, human);
  const current = () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!;
  const reject = async (reason = "重做") => {
    await engine.rejectStage(id, current().task_stage_id, human, { reason, expectedRunId: current().id, ...(current().unreconciled_nonce ? { expectedUnreconciled: true } : {}) });
    await desk.bridge.drain();
  };
  return { ...desk, request, connectionId, id, template, current, reject, auth };
}

async function setPrompt(f: Awaited<ReturnType<typeof setup>>, prompt: string) {
  const stages = f.template.stages.map((stage) => ({ ...stage, promptTemplate: prompt }));
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages })).status).toBe(200);
  f.template.stages = stages;
  const preview = await f.request(`/tasks/${f.id}/template-migration/preview`, "POST", {});
  expect(preview.status).toBe(200);
  const plan = await preview.json() as { canMigrate: boolean; planToken: string | null };
  expect(plan.canMigrate).toBe(true);
  expect((await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken: plan.planToken })).status).toBe(200);
}

it("reuses without resending the stage prompt and creates a new session when it changes", async () => {
  const f = await setup(ROLE);
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.creates[0]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[0]!.options.systemPrompt).toContain(stageInstructions(ROLE));
  await f.reject();
  await f.reject("再打回");
  const third = f.current();
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.sends.map((item) => item.text)).toEqual([
    reusePrompt("执行", 2, f.store.runs.listStageRuns(f.id)[1]!.id, true),
    reusePrompt("执行", 3, third.id, true),
  ]);
  for (const text of f.session.sends.map((item) => item.text)) {
    expect(text).not.toContain("Stage instructions:");
    expect(text).not.toContain(ROLE);
    expect(text).not.toMatch(/unchanged/i);
  }
  await setPrompt(f, "NEW");
  await f.reject("改词");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends).toHaveLength(2);
  const fresh = f.current();
  expect(fresh.paseo_agent_id).toBe(f.session.creates[1]!.agentId);
  expect(f.session.creates[1]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("NEW"));
  expect(f.session.creates[1]!.options.systemPrompt).not.toContain(ROLE);
  expect(latestConfirmation(f.store, f.id, f.session.creates[1]!.agentId)).toMatchObject({
    prompt: "NEW", stage_prompt_delivery: "native",
  });
  await f.reject("未再改");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends[2]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends[2]!.text).not.toContain("NEW");
});

it("reuses a confirmed empty prompt while it stays empty and creates a new session when text is added", async () => {
  const f = await setup("");
  expect(f.session.creates[0]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[0]!.options.systemPrompt).toBeUndefined();
  await f.reject();
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.sends[0]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(latestConfirmation(f.store, f.id, f.session.creates[0]!.agentId)).toMatchObject({
    prompt: "", stage_prompt_delivery: "native",
  });
  await setPrompt(f, "ADDED");
  await f.reject("加内容");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends).toHaveLength(1);
  expect(f.session.creates[1]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("ADDED"));
  await f.reject("保持");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends[1]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends[1]!.text).not.toContain("ADDED");
});

it("never reuses a non-empty fallback prompt but reuses a confirmed empty fallback prompt", async () => {
  const fallback = await setup("PROMPT", { candidates: ["cursor/gpt"] });
  expect(fallback.session.creates[0]!.options.prompt).toBe(`${startupLead(fallback.id, "原任务")}\n\nStage instructions:\nPROMPT`);
  expect(fallback.session.creates[0]!.options.systemPrompt).toBeUndefined();
  await fallback.reject();
  expect(fallback.session.creates).toHaveLength(2);
  expect(fallback.session.sends).toHaveLength(0);
  expect(fallback.session.creates[1]!.options.prompt).toContain("Stage instructions:\nPROMPT");
  expect(latestConfirmation(fallback.store, fallback.id, fallback.session.creates[0]!.agentId)).toMatchObject({
    prompt: "PROMPT", stage_prompt_delivery: "prompt_fallback",
  });

  const blank = await setup("", { candidates: ["cursor/gpt"] });
  await blank.reject();
  expect(blank.session.creates).toHaveLength(1);
  expect(blank.session.sends[0]!.text).toBe(reusePrompt("执行", blank.current().attempt, blank.current().id, true));
  expect(latestConfirmation(blank.store, blank.id, blank.session.creates[0]!.agentId)).toMatchObject({
    prompt: "", stage_prompt_delivery: "prompt_fallback",
  });
});

it("creates a new session for trailing-space changes and for legacy confirmations without a delivery channel", async () => {
  const f = await setup("NEW");
  f.store.workflow.updateActiveStagePrompt(f.id, f.store.workflow.listTaskStages(f.id)[0]!.id, "NEW ", new Date().toISOString());
  await f.reject();
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends).toHaveLength(0);
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("NEW "));

  const legacy = await setup("SAME");
  legacy.store.db.prepare("UPDATE stage_prompt_confirmations SET stage_prompt_delivery = NULL WHERE task_id = ?").run(legacy.id);
  await legacy.reject();
  expect(legacy.session.creates).toHaveLength(2);
  expect(legacy.session.sends).toHaveLength(0);
  expect(latestConfirmation(legacy.store, legacy.id, legacy.session.creates[1]!.agentId)).toMatchObject({
    prompt: "SAME", stage_prompt_delivery: "native",
  });
});

it("fails the run on a missing shared prompt snapshot before logging a reuse skip", async () => {
  const f = await setup("KEEP");
  const stageId = f.store.workflow.listTaskStages(f.id)[0]!.id;
  f.store.db.prepare("UPDATE task_stages SET shared_prompt_id = ?, shared_prompt_content = NULL, prompt_template = ? WHERE id = ?")
    .run("pt_missing", "LOCAL", stageId);
  await f.reject("缺快照");
  await expect.poll(() => f.current().status).toBe("error");
  expect(f.current().error).toBeTruthy();
  expect(f.current().paseo_agent_id).toBeNull();
  expect(f.store.collaboration.listActivity(f.id).some((row) => row.kind === "stage_agent_reuse_skipped")).toBe(false);
  expect(f.store.collaboration.listActivity(f.id).some((row) => row.kind === "stage_failed")).toBe(true);
});

it("confirms the prompt frozen at create when the template changes again before acknowledgement", async () => {
  const f = await setup("OLD");
  await setPrompt(f, "NEW");
  const create = f.session.createAgent.bind(f.session);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(f.session, "createAgent").mockImplementationOnce(async (options) => {
    entered.resolve();
    await release.promise;
    return create(options);
  });
  const pending = f.reject("改词");
  await entered.promise;
  await setPrompt(f, "NEWER");
  release.resolve();
  await pending;
  const created = f.current();
  expect(f.session.creates).toHaveLength(2);
  expect(created.paseo_agent_id).toBe(f.session.creates[1]!.agentId);
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("NEW"));
  expect(latestConfirmation(f.store, f.id, created.paseo_agent_id!)).toMatchObject({
    prompt: "NEW", stage_prompt_delivery: "native",
  });
  expect(f.session.sends).toHaveLength(0);
  await f.reject("下一轮");
  expect(f.session.creates).toHaveLength(3);
  expect(f.session.creates[2]!.options.systemPrompt).toContain(stageInstructions("NEWER"));
  expect(f.session.sends).toHaveLength(0);
});

it("sends the full prompt for a new session and a same-text next stage, and creates after a replacement", async () => {
  const same = "SAME <a> & \"q\"";
  const f = await setup(same, { stages: [
    { name: "先", kind: "agent", provider: "codex/gpt", promptTemplate: same, autoAdvance: true },
    { name: "后", kind: "agent", provider: "codex/gpt", promptTemplate: same },
  ] });
  expect(f.session.creates[0]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[0]!.options.systemPrompt).toContain(stageInstructions(same));
  await f.engine.deliverStage(f.id, f.current().id, human, { summary: "先完成" });
  await f.bridge.drain();
  expect(f.session.creates[1]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions(same));
  const replaced = await setup(same, { reuse: false });
  await replaced.reject();
  expect(replaced.session.creates).toHaveLength(2);
  expect(replaced.session.creates[1]!.options.prompt).toBe(startupLead(replaced.id, "原任务"));
  expect(replaced.session.creates[1]!.options.systemPrompt).toContain(stageInstructions(same));
  expect(replaced.session.sends).toHaveLength(0);
});

it("sends the full prompt when the original session cannot continue", async () => {
  const f = await setup(ROLE);
  f.session.agents = f.session.agents.map((agent) => ({ ...agent, archivedAt: "2026-01-01" }));
  await f.reject();
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.creates[1]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions(ROLE));
});

it("omits an unchanged prompt after a full stage remap and still sends the same text on the next stage", async () => {
  const same = "SAME <a> & \"q\"";
  const f = await setup(same, { stages: [
    { name: "先", kind: "agent", provider: "codex/gpt", promptTemplate: same, autoAdvance: false },
    { name: "后", kind: "agent", provider: "codex/gpt", promptTemplate: same },
  ] });
  const firstAgent = f.session.creates[0]!.agentId;
  const first = f.current();
  await f.engine.deliverStage(f.id, first.id, { kind: "agent", name: "先", stageRunId: first.id }, { summary: "先完成" });
  expect(f.store.tasks.getTask(f.id)?.workflow_state).toBe("waiting_human");
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages: f.template.stages, maxRejects: 4 })).status).toBe(200);
  const preview = await f.request(`/tasks/${f.id}/template-migration/preview`, "POST", {});
  expect(preview.status).toBe(200);
  const plan = await preview.json() as { canMigrate: boolean; planToken: string | null };
  expect(plan.canMigrate).toBe(true);
  expect((await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken: plan.planToken })).status).toBe(200);
  const mapped = f.store.workflow.listTaskStages(f.id);
  expect(mapped[0]?.prompt_template).toBe(same);
  expect((await f.request(`/tasks/${f.id}/stages/${mapped[0]!.id}/approve`, "POST", { expectedRunId: first.id })).status).toBe(200);
  expect(f.session.creates.at(-1)!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates.at(-1)!.options.systemPrompt).toContain(stageInstructions(same));
  const review = f.current();
  await f.engine.rejectStage(f.id, mapped[0]!.id, human, { reason: "回到先", expectedRunId: review.id });
  await f.bridge.drain();
  const back = f.current();
  expect(back.paseo_agent_id).toBe(firstAgent);
  expect(f.session.sends.at(-1)!.text).toBe(reusePrompt("先", back.attempt, back.id, true));
  expect(f.session.sends.at(-1)!.text).not.toContain(same);
});

it("keeps an in-place quota switch from rewriting the confirmed prompt", async () => {
  const f = await setup("OLD", { candidates: ["codex/gpt", "codex/other"] });
  f.session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "半截" });
  await expect.poll(() => f.session.sends.length).toBe(1);
  expect(f.session.sends[0]!.text).not.toContain("Stage instructions:");
  expect(f.session.sends[0]!.text).not.toContain("OLD");
  expect(f.session.creates).toHaveLength(1);
  const agentId = f.session.creates[0]!.agentId;
  f.session.agents = f.session.agents.map((agent) => agent.id === agentId ? { ...agent, provider: "codex/other" } : agent);
  await f.reject();
  expect(f.session.sends[1]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends[1]!.text).not.toContain("OLD");
});

it("creates a new session when the prompt changed before an in-place quota switch", async () => {
  const f = await setup("OLD", { candidates: ["codex/gpt", "codex/other"] });
  await setPrompt(f, "NEW");
  f.session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "又半截" });
  await expect.poll(() => f.session.sends.length).toBe(1);
  expect(f.session.sends[0]!.text).not.toContain("Stage instructions:");
  expect(f.session.sends[0]!.text).not.toContain("NEW");
  expect(f.session.creates).toHaveLength(1);
  const agentId = f.session.creates[0]!.agentId;
  expect(latestConfirmation(f.store, f.id, agentId)?.prompt).toBe("OLD");
  f.session.agents = f.session.agents.map((agent) => agent.id === agentId ? { ...agent, provider: "codex/other" } : agent);
  await f.reject();
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends).toHaveLength(1);
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("NEW"));
  expect(latestConfirmation(f.store, f.id, agentId)?.prompt).toBe("OLD");
});

it("rebuilds across providers with the current stage prompt", async () => {
  const f = await setup(ROLE, { candidates: ["codex/gpt", "omp/other"] });
  f.session.releaseAgentError({ error: "429 rate limit", lastMessage: "跨厂" });
  await expect.poll(() => f.session.creates.length).toBe(2);
  expect(f.session.creates[1]!.options.prompt).toBe(startupLead(f.id, "原任务"));
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions(ROLE));
});

it("does not remember a reuse the host did not accept and retries the unchanged reuse after reconnect", async () => {
  const f = await setup("OLD");
  const send = f.session.send.bind(f.session);
  let attempts = 0;
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error("offline"), { code: "DAEMON_NOT_CONNECTED" });
    return send(id, text, options);
  });
  await f.reject();
  expect(f.current().paseo_agent_id).toBeNull();
  expect(latestConfirmation(f.store, f.id, f.session.creates[0]!.agentId)?.prompt).toBe("OLD");
  expect(confirmationCount(f.store, f.id)).toBe(1);
  await f.engine.reconcileAfterConnect();
  await expect.poll(() => f.session.sends.length).toBe(1);
  expect(f.session.sends[0]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  await expect.poll(() => f.current().paseo_agent_id).toBe(f.session.creates[0]!.agentId);
  expect(latestConfirmation(f.store, f.id, f.session.creates[0]!.agentId)?.prompt).toBe("OLD");
  expect(confirmationCount(f.store, f.id)).toBe(2);
});

it("creates a replacement when reuse is rejected online and leaves the original confirmation untouched", async () => {
  const f = await setup("OLD");
  vi.spyOn(f.session, "send").mockRejectedValueOnce(new Error("daemon rejected"));
  await f.reject();
  expect(f.session.creates).toHaveLength(2);
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]!.agentId);
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("OLD"));
  expect(latestConfirmation(f.store, f.id, f.session.creates[0]!.agentId)?.prompt).toBe("OLD");
  expect(latestConfirmation(f.store, f.id, f.session.creates[1]!.agentId)?.prompt).toBe("OLD");
  expect(confirmationCount(f.store, f.id)).toBe(2);
});

it("skips reuse before sending when the stage prompt changed", async () => {
  const f = await setup("OLD");
  await setPrompt(f, "NEW");
  await f.reject();
  expect(f.session.sends).toHaveLength(0);
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.creates[1]!.options.systemPrompt).toContain(stageInstructions("NEW"));
});

it("confirms an unknown reuse only after the turn is proved and then reuses without resending", async () => {
  const f = await setup("OLD");
  const send = f.session.send.bind(f.session);
  const turnId = "proved-turn";
  vi.spyOn(f.session, "send").mockImplementationOnce(async (id, text, options) => {
    await send(id, text, options);
    throw Object.assign(new Error("acknowledgement lost"), { outcome: "unknown" });
  });
  await f.reject();
  const admitted = f.session.sends[0]!;
  expect(admitted.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(admitted.text).not.toContain("OLD");
  expect(confirmationCount(f.store, f.id)).toBe(1);
  f.session.submittedPrompts.push({ agentId: admitted.id, clientMessageId: admitted.messageId, turnId });
  f.session.agents = f.session.agents.map((agent) => agent.id === admitted.id
    ? { ...agent, status: "running", activeTurn: { turnId, startedAt: "2026-02-01" } } : agent);
  await f.engine.reconcileAfterConnect();
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current().paseo_agent_id).toBe(admitted.id);
  expect(confirmationCount(f.store, f.id)).toBe(2);
  await f.reject("已证实后再打回");
  expect(f.session.sends[1]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends[1]!.text).not.toContain("OLD");
  expect(f.session.creates).toHaveLength(1);
});

it("does not confirm an unknown reuse that is never proved and reuses the original confirmation on reentry", async () => {
  const f = await setup("OLD");
  vi.spyOn(f.session, "send").mockRejectedValueOnce(Object.assign(new Error("request timed out"), { outcome: "unknown" }));
  await f.reject();
  await f.engine.reconcileAfterConnect();
  expect(f.current().unreconciled_nonce).toBeTruthy();
  expect(confirmationCount(f.store, f.id)).toBe(1);
  await f.reject("对账失败后重做");
  expect(f.session.sends.at(-1)!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends.at(-1)!.text).not.toContain("OLD");
  expect(f.current().paseo_agent_id).toBe(f.session.creates[0]!.agentId);
  expect(confirmationCount(f.store, f.id)).toBe(2);
});

it("deletes confirmed stage prompts with the task and with the project", async () => {
  const marker = "LEAK-MARKER-7f3a";
  const taskDesk = await setup(marker);
  expect(taskDesk.session.creates[0]!.options.systemPrompt).toContain(marker);
  await setPrompt(taskDesk, "replacement-after-confirm");
  expect(latestConfirmation(taskDesk.store, taskDesk.id)?.prompt).toBe(marker);
  const removed = await taskDesk.request(`/tasks/${taskDesk.id}`, "DELETE");
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true });
  expect(taskDesk.store.tasks.getTask(taskDesk.id)).toBeNull();
  expect(taskDesk.store.runs.listStageRuns(taskDesk.id)).toEqual([]);
  expect(confirmationCount(taskDesk.store, taskDesk.id)).toBe(0);
  expect(taskDesk.store.templates.getWorkflowTemplate(taskDesk.template.id)).toBeTruthy();

  const projectDesk = await setup(marker);
  const projectId = projectDesk.store.tasks.getTask(projectDesk.id)!.project_id;
  const connectionId = projectDesk.connectionId;
  await setPrompt(projectDesk, "replacement-after-confirm");
  expect(latestConfirmation(projectDesk.store, projectDesk.id)?.prompt).toBe(marker);
  const removedProject = await projectDesk.request(`/projects/${projectId}`, "DELETE");
  expect(removedProject.status).toBe(200);
  expect(await removedProject.json()).toEqual({ ok: true });
  expect(projectDesk.store.tasks.getProject(projectId)).toBeNull();
  expect(projectDesk.store.tasks.getTask(projectDesk.id)).toBeNull();
  expect(projectDesk.store.runs.listStageRuns(projectDesk.id)).toEqual([]);
  expect(confirmationCount(projectDesk.store, projectDesk.id)).toBe(0);
  expect(projectDesk.store.connections.getConnection(connectionId)).toBeTruthy();
  expect(projectDesk.store.templates.getWorkflowTemplate(projectDesk.template.id)).toBeTruthy();
});

it("deletes a project that has more tasks than SQLite's bound-variable limit", async () => {
  const f = await setup("keep");
  const created = await f.request("/projects", "POST", { name: "大量", defaultConnectionId: f.connectionId, defaultCwd: "/repo" });
  expect(created.status).toBe(201);
  const projectId = (await created.json()).project.id as string;
  const count = sqliteVariableLimit(f.store) + 1;
  const insert = f.store.db.prepare(`INSERT INTO tasks(
    id, project_id, title, description, status, owner_type, owner_name, reviewer_name, created_at, updated_at
  ) VALUES (?, ?, 't', '', 'backlog', 'human', 'o', 'o', 't0', 't0')`);
  f.store.db.transaction(() => {
    for (let i = 0; i < count; i += 1) insert.run(`tsk_bulk_${i}`, projectId);
  })();
  f.store.db.prepare(`INSERT INTO stage_prompt_confirmations(
    task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
  ) VALUES ('tsk_bulk_0', 'tstg_bulk', 'run_bulk', ?, 0, 'agt_bulk', 'LEAK-BULK', 't0')`).run(f.connectionId);
  const removed = await f.request(`/projects/${projectId}`, "DELETE");
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true });
  expect(f.store.tasks.getProject(projectId)).toBeNull();
  expect(f.store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?").get(projectId)).toEqual({ n: 0 });
  expect(f.store.db.prepare("SELECT COUNT(*) AS n FROM stage_prompt_confirmations WHERE prompt = 'LEAK-BULK'").get()).toEqual({ n: 0 });
  expect(f.store.tasks.getTask(f.id)).toBeTruthy();
}, 60_000);

it("confirms the prompt frozen at create, not a migration that landed while create was unknown", async () => {
  const f = await setup("OLD");
  const create = f.session.createAgent.bind(f.session);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(f.session, "createAgent").mockImplementationOnce(async (options) => {
    await create(options);
    entered.resolve();
    await release.promise;
    throw Object.assign(new Error("ack lost"), { outcome: "unknown" });
  });
  const projectId = f.store.tasks.getTask(f.id)!.project_id;
  const other = await (await f.request("/tasks", "POST", { title: "冻结", projectId, templateId: f.template.id })).json();
  const launching = f.engine.startWorkflow(other.task.id, human);
  await entered.promise;
  const stages = f.template.stages.map((stage) => ({ ...stage, promptTemplate: "NEW" }));
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages })).status).toBe(200);
  const preview = await f.request(`/tasks/${other.task.id}/template-migration/preview`, "POST", {});
  expect(preview.status).toBe(200);
  const plan = await preview.json() as { canMigrate: boolean; planToken: string | null };
  expect(plan.canMigrate).toBe(true);
  expect((await f.request(`/tasks/${other.task.id}/template-migration`, "POST", { planToken: plan.planToken })).status).toBe(200);
  release.resolve();
  await launching;
  await f.engine.reconcileAfterConnect();
  await expect.poll(() => {
    const run = f.store.runs.getStageRun(f.store.tasks.getTask(other.task.id)!.current_run_id!)!;
    return { status: run.status, confirmed: latestConfirmation(f.store, other.task.id)?.prompt ?? null, agent: Boolean(run.paseo_agent_id), unreachable: run.paseo_unreachable_at };
  }).toMatchObject({ status: "running", confirmed: "OLD", agent: true, unreachable: null });
  const run = f.store.runs.getStageRun(f.store.tasks.getTask(other.task.id)!.current_run_id!)!;
  const oldAgent = run.paseo_agent_id!;
  await f.engine.rejectStage(other.task.id, run.task_stage_id, human, { reason: "重做", expectedRunId: run.id });
  await f.bridge.drain();
  const otherCreates = f.session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === other.task.id);
  expect(otherCreates).toHaveLength(2);
  expect(otherCreates[1]!.options.prompt).toBe(startupLead(other.task.id, "冻结"));
  expect(otherCreates[1]!.options.systemPrompt).toContain(stageInstructions("NEW"));
  expect(f.session.sends.filter((item) => item.id === oldAgent)).toHaveLength(0);
  expect(latestConfirmation(f.store, other.task.id, oldAgent)?.prompt).toBe("OLD");
});

it("does not backfill an upgraded run, creates once, then reuses the new confirmation", async () => {
  const f = await setup(ROLE);
  const root = f.root;
  const session = f.session;
  const id = f.id;
  const passphrase = f.passphrase;
  await f.close();
  opened.pop();
  const file = path.join(root, "desk", "desk.sqlite");
  const raw = new Database(file);
  const before = raw.prepare("SELECT prompt_template FROM task_stages WHERE archived_at IS NULL").get() as { prompt_template: string };
  expect(before.prompt_template).toBe(ROLE);
  raw.exec("ALTER TABLE stage_runs DROP COLUMN pending_stage_prompt");
  const stageRunColumns = new Set((raw.prepare("PRAGMA table_info(stage_runs)").all() as { name: string }[]).map((column) => column.name));
  for (const column of ["confirmed_stage_prompt", "stage_prompt_confirmed_at"]) {
    if (stageRunColumns.has(column)) raw.exec(`ALTER TABLE stage_runs DROP COLUMN ${column}`);
  }
  raw.exec("DROP TABLE stage_prompt_confirmations");
  raw.close();
  const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") }, { opener: () => session, waitTimeoutMs: 30 });
  opened.push({ ...desk, root, passphrase, session });
  const store = desk.store;
  const reopenedColumns = new Set((store.db.prepare("PRAGMA table_info(stage_runs)").all() as { name: string }[]).map((column) => column.name));
  expect(reopenedColumns.has("confirmed_stage_prompt")).toBe(false);
  expect(reopenedColumns.has("stage_prompt_confirmed_at")).toBe(false);
  expect(store.workflow.listTaskStages(id)[0]?.prompt_template).toBe(ROLE);
  const auth = await login(desk.app, passphrase);
  const request = (apiPath: string, method: string, body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${apiPath}`, body);
    return desk.app.request(`http://localhost/api${apiPath}`,
      authed(auth, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }));
  };
  expect((await request(`/connections/${store.runs.listStageRuns(id)[0]!.connection_id}/watch`, "POST", {})).status).toBe(200);
  const current = () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!;
  await desk.engine.rejectStage(id, current().task_stage_id, human, { reason: "升级后", expectedRunId: current().id });
  await desk.bridge.drain();
  expect(session.creates).toHaveLength(2);
  expect(session.creates[1]!.options.prompt).toBe(startupLead(id, "原任务"));
  expect(session.creates[1]!.options.systemPrompt).toContain(stageInstructions(ROLE));
  expect(session.sends).toHaveLength(0);
  expect(latestConfirmation(store, id)).toMatchObject({ prompt: ROLE, stage_prompt_delivery: "native" });
  await desk.engine.rejectStage(id, current().task_stage_id, human, { reason: "第二次", expectedRunId: current().id });
  await desk.bridge.drain();
  expect(session.sends.at(-1)!.text).toBe(reusePrompt("执行", current().attempt, current().id, true));
  expect(session.sends.at(-1)!.text).not.toContain(ROLE);
});

it("keeps per-session confirmations across a same-run cross-provider rebuild", async () => {
  const f = await setup("OLD", { candidates: ["codex/gpt", "omp/other"] });
  const firstAgent = f.session.creates[0]!.agentId;
  const runId = f.current().id;
  f.session.releaseAgentError({ error: "429 rate limit", lastMessage: "跨厂" }, firstAgent);
  await expect.poll(() => f.session.creates.length).toBe(2);
  expect(f.current().id).toBe(runId);
  const secondAgent = f.session.creates[1]!.agentId;
  expect(f.current().paseo_agent_id).toBe(secondAgent);
  expect(f.current().provider).toBe("omp/other");
  const rows = f.store.db.prepare(
    "SELECT agent_id, prompt, stage_prompt_delivery FROM stage_prompt_confirmations WHERE stage_run_id = ? ORDER BY id",
  ).all(runId) as Array<{ agent_id: string; prompt: string; stage_prompt_delivery: string | null }>;
  expect(rows).toEqual([
    { agent_id: firstAgent, prompt: "OLD", stage_prompt_delivery: "native" },
    { agent_id: secondAgent, prompt: "OLD", stage_prompt_delivery: "native" },
  ]);
  await f.reject("同运行换绑后重做");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends.at(-1)!.id).toBe(secondAgent);
  expect(f.session.sends.at(-1)!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
});

it("uses confirmation order when the clock moves backward", async () => {
  const f = await setup("NEW", { now: () => new Date("2026-06-01T00:00:10.000Z") });
  const run = f.current();
  // The previous confirmation has a later clock value, but a lower append ID.
  f.store.db.prepare("UPDATE stage_prompt_confirmations SET prompt = 'OLD' WHERE stage_run_id = ?").run(run.id);
  f.store.transaction(() => {
    f.store.runs.setPendingStagePrompt(run.id, "NEW", { delivery: "native" });
    f.store.runs.confirmPendingStagePrompt(run.id, "2026-06-01T00:00:09.000Z", {
      connectionId: f.connectionId, endpointGeneration: run.paseo_endpoint_generation ?? 0, agentId: run.paseo_agent_id!,
    });
  });
  await f.reject("未再改");
  expect(f.session.creates).toHaveLength(1);
  expect(f.current().paseo_agent_id).toBe(run.paseo_agent_id);
  expect(f.session.sends[0]!.text).toBe(reusePrompt("执行", f.current().attempt, f.current().id, true));
  expect(f.session.sends[0]!.text).not.toContain("NEW");
});
