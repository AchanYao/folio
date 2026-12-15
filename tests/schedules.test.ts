import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { HostSchedulesDto, ScheduleDetailDto, ScheduleRunDto, ScheduleSummaryDto } from "@shared/dto/schedules.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { ScheduleRecordRaw } from "../server/paseo/schedule-session.js";
import { fixturePassphrase, authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("paseo schedules", () => {
  it("lists live and offline hosts, mutates a new-agent schedule, and refuses mcp injection", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const offline = await connect(desk, auth, "离线机", false);

    const anon = await desk.app.request("http://localhost/api/schedules");
    expect(anon.status).toBe(401);
    const noCsrf = await desk.app.request("http://localhost/api/connections/" + live + "/schedules", {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "x", cron: "0 9 * * *", provider: "omp/viate/grok-4.7", cwd: "/work/app" }),
    });
    expect(noCsrf.status).toBe(403);

    const rejected = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "跑一下",
      cron: "0 9 * * *",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      mcpServers: { folio: { url: "http://folio" } },
    });
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe("mcp_injection_disabled");
    expect(session.schedules).toHaveLength(0);

    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "跑一下",
      cron: "not cron",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    })).status).toBe(400);
    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "跑一下",
      cron: "0 9 * * *",
      timezone: "Mars/Phobos",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    })).status).toBe(400);
    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "跑一下",
      cron: "0 9 * * *",
      provider: "omp",
      cwd: "/work/app",
    })).status).toBe(400);
    expect((await human(desk, auth, "POST", `/api/connections/${offline}/schedules`, {
      prompt: "跑一下",
      cron: "0 9 * * *",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    })).status).toBe(409);

    const created = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      name: "早报",
      prompt: "汇总今天的变更",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      modeId: "full",
      thinkingOptionId: "high",
      isolation: "worktree",
      archiveOnFinish: true,
      maxRuns: 3,
      expiresAt: "2026-12-01T09:00:00+08:00",
      runOnCreate: false,
    });
    expect(created.status).toBe(201);
    const schedule = (await created.json() as { schedule: ScheduleSummaryDto }).schedule;
    expect(schedule.connectionId).toBe(live);
    expect(schedule.target).toMatchObject({
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", modeId: "full", isolation: "worktree" },
    });
    expect(JSON.stringify(schedule)).not.toContain("mcpServers");
    const stored = session.schedules[0];
    expect(stored?.target).toMatchObject({ type: "new-agent", config: { provider: "omp", model: "viate/grok-4.7" } });
    expect(stored && stored.target.type === "new-agent" ? stored.target.config.mcpServers : "present").toBeUndefined();

    const listed = await human(desk, auth, "GET", "/api/schedules");
    expect(listed.status).toBe(200);
    const hosts = (await listed.json() as { hosts: HostSchedulesDto[] }).hosts;
    const liveHost = hosts.find((item) => item.connectionId === live);
    const offlineHost = hosts.find((item) => item.connectionId === offline);
    expect(liveHost).toMatchObject({ online: true, error: null });
    expect(liveHost?.schedules.map((item) => item.id)).toEqual([schedule.id]);
    expect(offlineHost).toMatchObject({ online: false, error: "宿主机当前未连接。", schedules: [] });

    const filtered = await human(desk, auth, "GET", `/api/schedules?connectionId=${live}`);
    expect((await filtered.json() as { hosts: HostSchedulesDto[] }).hosts).toHaveLength(1);
    const one = await human(desk, auth, "GET", `/api/connections/${live}/schedules`);
    expect((await one.json() as { schedules: ScheduleSummaryDto[] }).schedules).toHaveLength(1);

    const inspected = await human(desk, auth, "GET", `/api/connections/${live}/schedules/${schedule.id}`);
    expect(inspected.status).toBe(200);
    expect((await inspected.json() as { schedule: ScheduleDetailDto }).schedule.id).toBe(schedule.id);

    const patched = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${schedule.id}`, {
      prompt: "改过的提示",
      cadence: { type: "cron", expression: "15 8 * * *", timezone: "Asia/Shanghai" },
      provider: "omp/cursor/grok-4.7",
      cwd: "/work/other",
      modeId: "full",
    });
    expect(patched.status).toBe(200);
    expect((await patched.json() as { schedule: ScheduleSummaryDto }).schedule.target).toMatchObject({
      type: "new-agent",
      config: { provider: "omp", model: "cursor/grok-4.7", cwd: "/work/other" },
    });

    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules/${schedule.id}/pause`, {})).status).toBe(200);
    expect(session.schedules[0]?.status).toBe("paused");
    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules/${schedule.id}/resume`, {})).status).toBe(200);
    expect(session.schedules[0]?.status).toBe("active");

    const once = await human(desk, auth, "POST", `/api/connections/${live}/schedules/${schedule.id}/run-once`, {});
    expect(once.status).toBe(200);
    expect((await once.json() as { run: ScheduleRunDto | null }).run?.status).toBe("succeeded");
    const logs = await human(desk, auth, "GET", `/api/connections/${live}/schedules/${schedule.id}/logs`);
    expect((await logs.json() as { runs: ScheduleRunDto[] }).runs).toHaveLength(1);

    expect((await human(desk, auth, "DELETE", `/api/connections/${live}/schedules/${schedule.id}`)).status).toBe(200);
    expect(session.schedules).toHaveLength(0);
    expect((await human(desk, auth, "GET", `/api/connections/${live}/schedules/${schedule.id}`)).status).toBe(404);
  });

  it("redacts mcp secrets and known host passwords for humans and admin readers only", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "folio-host-pw-991";
    const live = await connect(desk, auth, "机密机", true, password);
    session.schedules.push(secretSchedule(password));
    const admin = await issueToken(desk, auth, "管家");

    const bodies = [
      await (await human(desk, auth, "GET", "/api/schedules")).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_secret`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_secret/logs`)).json(),
      await (await agent(desk, admin, "GET", "/api/agent/v1/schedules")).json(),
    ];
    const listed = await rpc(desk, admin, "tools/call", { name: "list_schedules", arguments: {} });
    expect(listed.result?.isError).not.toBe(true);
    bodies.push(JSON.parse(listed.result?.content?.[0]?.text ?? "{}"));
    for (const body of bodies) assertRedacted(JSON.stringify(body));
    const withTarget = bodies.filter((body) => JSON.stringify(body).includes("secretSvc"));
    expect(withTarget.length).toBeGreaterThan(0);
    for (const body of withTarget) {
      const packed = JSON.stringify(body);
      expect(packed).toContain("Authorization");
      expect(packed).toContain("API_KEY");
      expect(packed).toContain("[redacted]");
    }
    expect(JSON.stringify(session.schedules[0])).toContain("raw-super-secret");
    expect(JSON.stringify(session.schedules[0])).toContain(password);

    const project = await human(desk, auth, "POST", "/api/projects", { name: "阶段权限" });
    expect(project.status).toBe(201);
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const template = await human(desk, auth, "POST", "/api/templates", { name: "权限夹具", stages: [{ name: "人工", kind: "human_only" }] });
    expect(template.status).toBe(201);
    const templateId = ((await template.json()) as { template: { id: string } }).template.id;
    const task = await human(desk, auth, "POST", "/api/tasks", { projectId, templateId, title: "权限夹具" });
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/schedules")).status).toBe(403);
    expect((await agent(desk, "folio_run_not-a-real-token", "GET", "/api/agent/v1/schedules")).status).toBe(401);
    const runTool = await rpc(desk, runToken, "tools/call", { name: "list_schedules", arguments: {} });
    expect(runTool.result?.isError).toBe(true);
    const hidden = await rpc(desk, runToken, "tools/list", {});
    expect(hidden.result?.tools?.some((tool) => tool.name === "list_schedules")).toBe(false);
    const adminTools = await rpc(desk, admin, "tools/list", {});
    expect(adminTools.result?.tools?.some((tool) => tool.name === "list_schedules")).toBe(true);
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      expect((await agent(desk, admin, method, "/api/agent/v1/schedules", {})).status).toBe(404);
      expect((await agent(desk, admin, method, `/api/agent/v1/connections/${live}/schedules`, {})).status).toBe(404);
    }
  });

  it("keeps a capability failure on one host from blanking the others", async () => {
    const session = new FakeSession();
    session.failSchedules = new Error("unknown message type: schedule/list");
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "旧版本", true);
    await connect(desk, auth, "没连上", false);
    const response = await human(desk, auth, "GET", "/api/schedules");
    expect(response.status).toBe(200);
    const hosts = (await response.json() as { hosts: HostSchedulesDto[] }).hosts;
    expect(hosts.find((item) => item.connectionId === live)).toMatchObject({
      online: false,
      schedules: [],
    });
    expect(hosts.find((item) => item.connectionId === live)?.error).toContain("该宿主机版本暂不支持定时任务或该字段");
    expect(hosts.find((item) => item.connectionName === "没连上")?.error).toBe("宿主机当前未连接。");
    const direct = await human(desk, auth, "GET", `/api/connections/${live}/schedules`);
    expect(direct.status).toBe(502);
    expect((await direct.json() as { error: { message: string } }).error.message).toContain("该宿主机版本暂不支持定时任务或该字段");
  });

  it("strips nested credentials, url userinfo, and provider options from every reader", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "folio-host-pw-991";
    const live = await connect(desk, auth, "嵌套机密", true, password);
    session.schedules.push(nestedSecretSchedule(password));
    const admin = await issueToken(desk, auth, "管家");
    const bodies = [
      await (await human(desk, auth, "GET", "/api/schedules")).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_nested`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_nested/logs`)).json(),
      await (await agent(desk, admin, "GET", "/api/agent/v1/schedules")).json(),
    ];
    const listed = await rpc(desk, admin, "tools/call", { name: "list_schedules", arguments: {} });
    expect(listed.result?.isError).not.toBe(true);
    bodies.push(JSON.parse(listed.result?.content?.[0]?.text ?? "{}"));
    for (const body of bodies) {
      const packed = JSON.stringify(body);
      for (const secret of [password, "raw-opt-secret", "raw-feature-secret", "raw-nested-header", "raw-nested-env", "onlyuser@", "raw-query-key", "raw-run-token", "providerOptions", "featureValues"]) {
        expect(packed).not.toContain(secret);
      }
      assertHeaderEnvRedacted(body);
    }
    expect(JSON.stringify(session.schedules[0])).toContain("raw-opt-secret");
    expect(JSON.stringify(session.schedules[0])).toContain(password);
  });

  it("patches only the fields that were sent and can clear nullable limits", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const created = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      name: "早报",
      prompt: "原始提示不能被只改名覆盖",
      cron: "0 9 * * *",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      modeId: "full",
      thinkingOptionId: "high",
      maxRuns: 4,
      expiresAt: "2026-12-01T09:00:00+08:00",
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { schedule: ScheduleSummaryDto }).schedule.id;
    const before = session.schedules[0];
    const renamed = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, { name: "只改名" });
    expect(renamed.status).toBe(200);
    expect(session.schedules[0]?.name).toBe("只改名");
    expect(session.schedules[0]?.prompt).toBe(before?.prompt);
    expect(session.schedules[0]?.cadence).toEqual(before?.cadence);
    const cleared = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, {
      maxRuns: null,
      expiresAt: null,
      modeId: null,
      thinkingOptionId: null,
    });
    expect(cleared.status).toBe(200);
    const stored = session.schedules[0];
    expect(stored?.maxRuns).toBeNull();
    expect(stored?.expiresAt).toBeNull();
    expect(stored?.prompt).toBe("原始提示不能被只改名覆盖");
    expect(stored && stored.target.type === "new-agent" ? stored.target.config.modeId : "kept").toBeNull();
    expect(stored && stored.target.type === "new-agent" ? stored.target.config.thinkingOptionId : "kept").toBeNull();

    session.schedules.push(agentSchedule());
    const agentPatched = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/sch_agent`, { name: "会话改名" });
    expect(agentPatched.status).toBe(200);
    const agentStored = session.schedules.find((item) => item.id === "sch_agent");
    expect(agentStored?.name).toBe("会话改名");
    expect(agentStored?.prompt).toBe("不要改提示");
    expect(agentStored?.target).toEqual({ type: "agent", agentId: "agt_existing" });
  });

  it("rejects ambiguous or untyped cadence and a write timeout stays unknown", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const created = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "保留",
      cron: "0 9 * * *",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    });
    const id = (await created.json() as { schedule: ScheduleSummaryDto }).schedule.id;
    for (const body of [
      { cadence: { expression: "15 8 * * *" } },
      { cadence: { type: "every", everyMs: 1000 } },
      { cadence: { type: "cron", expression: "15 8 * * *", timezone: 8 } },
      { cron: "15 8 * * *", cadence: { type: "cron", expression: "15 8 * * *" } },
    ]) {
      const rejected = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, body);
      expect(rejected.status).toBe(400);
    }
    expect(session.schedules[0]?.prompt).toBe("保留");
    expect(session.schedules[0]?.cadence).toEqual({ type: "cron", expression: "0 9 * * *" });
    session.failUpdate = new Error("schedule/update timed out (60000ms)");
    const timed = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, { name: "超时后的名字" });
    expect(timed.status).toBe(504);
    const timedBody = await timed.json() as { error: { code: string; message: string } };
    expect(timedBody.error.code).toBe("schedule_timeout");
    expect(timedBody.error.message).toBe("请求超时，结果未知，请刷新确认后再操作，避免重复执行");
    expect(session.schedules[0]?.name).not.toBe("超时后的名字");
  });

  it("blocks a live run token, a cross-origin session write, and an admin bearer on the human route", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const project = await human(desk, auth, "POST", "/api/projects", { name: "权限项目", defaultConnectionId: live, defaultCwd: "/work/app" });
    const projectId = (await project.json() as { project: { id: string } }).project.id;
    const template = await human(desk, auth, "POST", "/api/templates", {
      name: "权限模板",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{
        name: "开发实现",
        kind: "agent",
        position: 0,
        promptTemplate: "开发实现角色",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        autoAdvance: true,
      }],
    });
    expect(template.status).toBe(201);
    const templateId = (await template.json() as { template: { id: string } }).template.id;
    const task = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "令牌任务", templateId });
    const taskId = (await task.json() as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(runToken).toMatch(/^folio_run_/);
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/schedules")).status).toBe(403);
    const tool = await rpc(desk, runToken, "tools/call", { name: "list_schedules", arguments: {} });
    expect(tool.result?.isError).toBe(true);

    const cross = await desk.app.request(`http://localhost/api/connections/${live}/schedules`, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "https://evil.example", "content-type": "application/json", "x-desk-csrf": auth.csrf },
      body: JSON.stringify({ prompt: "越权", cron: "0 9 * * *", provider: "omp/viate/grok-4.7", cwd: "/work/app" }),
    });
    expect(cross.status).toBe(403);
    expect((await cross.json() as { error: { code: string } }).error.code).toBe("origin");

    const admin = await issueToken(desk, auth, "管家");
    const bearer = await desk.app.request(`http://localhost/api/connections/${live}/schedules`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "冒充", cron: "0 9 * * *", provider: "omp/viate/grok-4.7", cwd: "/work/app" }),
    });
    expect(bearer.status).toBe(401);
  });

  it("returns healthy schedules while one host fails schema checks and another stays silent", async () => {
    const healthy = await aggregateHost("healthy");
    const invalid = await aggregateHost("invalid");
    const silent = await aggregateHost("silent");
    const root = await mkdtemp(path.join(tmpdir(), "folio-sched-agg-"));
    const dataDir = path.join(root, "desk");
    const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { scheduleListTimeoutMs: 80 });
    const passphrase = fixturePassphrase(desk.store);
    opened.push({ root, close: () => desk.close() });
    try {
      const auth = await login(desk.app, passphrase);
      const healthyId = await connect(desk, auth, "健康机", true, undefined, healthy.url);
      const invalidId = await connect(desk, auth, "协议机", true, undefined, invalid.url);
      const silentId = await connect(desk, auth, "沉默机", true, undefined, silent.url);
      const started = Date.now();
      const response = await human(desk, auth, "GET", "/api/schedules");
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(response.status).toBe(200);
      const hosts = (await response.json() as { hosts: HostSchedulesDto[] }).hosts;
      const live = hosts.find((item) => item.connectionId === healthyId);
      expect(live).toMatchObject({ online: true, error: null });
      expect(live?.schedules.map((item) => item.id).sort()).toEqual(["sch_real_a", "sch_real_b"]);
      expect(hosts.find((item) => item.connectionId === invalidId)?.error).toContain("不兼容的协议格式");
      expect(hosts.find((item) => item.connectionId === silentId)?.error).toBe("读取定时任务超时，该宿主机未及时应答。");
      expect(hosts.find((item) => item.connectionId === invalidId)?.schedules).toEqual([]);
      expect(hosts.find((item) => item.connectionId === silentId)?.schedules).toEqual([]);
    } finally {
      await desk.close();
      await healthy.close();
      await invalid.close();
      await silent.close();
    }
  });

  it("redacts modeId, cadence text, and array-shaped mcp headers and env", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "folio-mode-pw-7741";
    const live = await connect(desk, auth, "数组机密", true, password);
    session.schedules.push(arraySecretSchedule(password), agentSecretSchedule(password));
    const admin = await issueToken(desk, auth, "管家");
    const bodies = [
      await (await human(desk, auth, "GET", "/api/schedules")).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_array`)).json(),
      await (await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_array/logs`)).json(),
      await (await agent(desk, admin, "GET", "/api/agent/v1/schedules")).json(),
    ];
    const listed = await rpc(desk, admin, "tools/call", { name: "list_schedules", arguments: {} });
    expect(listed.result?.isError).not.toBe(true);
    bodies.push(JSON.parse(listed.result?.content?.[0]?.text ?? "{}"));
    for (const body of bodies) {
      const packed = JSON.stringify(body);
      for (const secret of [password, "array-secret-val", "array-env-val", "array-bearer-val"]) {
        expect(packed).not.toContain(secret);
      }
    }
    const stored = JSON.stringify(session.schedules);
    expect(stored).toContain(password);
    expect(stored).toContain("array-secret-val");
    expect(stored).toContain("array-env-val");
  });

  it("rejects a non-string cron and a cadence mixed with a top-level timezone", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const created = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "保留",
      cron: "0 9 * * *",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { schedule: ScheduleSummaryDto }).schedule.id;
    const numeric = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, { cron: 123 });
    expect(numeric.status).toBe(400);
    expect((await numeric.json() as { error: { code: string } }).error.code).toBe("bad_cadence");
    const mixed = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/${id}`, {
      cadence: { type: "cron", expression: "0 9 * * *" },
      timezone: "Bad/Zone",
    });
    expect(mixed.status).toBe(400);
    expect((await mixed.json() as { error: { code: string } }).error.code).toBe("bad_cadence");
    const zoneOnly = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      prompt: "只有时区",
      timezone: "Asia/Shanghai",
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
    });
    expect(zoneOnly.status).toBe(400);
    expect((await zoneOnly.json() as { error: { code: string } }).error.code).toBe("bad_cadence");
    expect(session.schedules).toHaveLength(1);
    expect(session.schedules[0]?.prompt).toBe("保留");
    expect(session.schedules[0]?.cadence).toEqual({ type: "cron", expression: "0 9 * * *" });
  });

  it("marks promptRedacted when URL query credentials are redacted and rejects unsafe maxRuns", async () => {
    const session = new FakeSession();
    session.schedules.push({
      id: "sch_url_sig",
      name: "带签名链接",
      prompt: "拉取 https://hooks.example.test/run?sig=raw-sig-value&ok=1",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app" } },
      status: "active",
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
      nextRunAt: "2026-11-27T00:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: 3,
    });
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);

    const listed = await human(desk, auth, "GET", `/api/connections/${live}/schedules`);
    expect(listed.status).toBe(200);
    const listedBody: { schedules: ScheduleSummaryDto[] } = await listed.json();
    const item = listedBody.schedules[0]!;
    expect(item.prompt).not.toContain("raw-sig-value");
    expect(item.promptRedacted).toBe(true);

    const huge = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/sch_url_sig`, {
      maxRuns: Number.MAX_SAFE_INTEGER + 10,
    });
    expect(huge.status).toBe(400);
    const overLimit = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/sch_url_sig`, {
      maxRuns: 2_000_000,
    });
    expect(overLimit.status).toBe(400);
    expect(session.schedules[0]?.maxRuns).toBe(3);
  });

  it("creates a schedule for an active or resumable closed agent and does not fall back to new-agent", async () => {
    const session = new FakeSession();
    const activeId = "11111111-1111-4111-8111-111111111111";
    const closedId = "22222222-2222-4222-8222-222222222222";
    session.agents.push(
      sampleAgent({ id: activeId, title: "早会会话", status: "idle", resumable: true, updatedAt: "2026-12-01T00:00:00.000Z" }),
      sampleAgent({ id: closedId, title: "可续会话", status: "closed", resumable: true, updatedAt: "2026-12-02T00:00:00.000Z" }),
    );
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const offline = await connect(desk, auth, "离线机", false);

    const created = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, agentScheduleBody(activeId));
    expect(created.status).toBe(201);
    const schedule = (await created.json() as { schedule: ScheduleSummaryDto }).schedule;
    expect(schedule.target).toEqual({ type: "agent", agentId: activeId });
    expect(JSON.stringify(schedule)).not.toContain("mcpServers");
    expect(session.schedules[0]?.target).toEqual({ type: "agent", agentId: activeId });
    expect(session.refreshCalls).toBeGreaterThan(0);

    const resumable = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      ...agentScheduleBody(closedId),
      name: "可续",
      prompt: "发给可续会话",
    });
    expect(resumable.status).toBe(201);
    expect((await resumable.json() as { schedule: ScheduleSummaryDto }).schedule.target).toEqual({ type: "agent", agentId: closedId });
    expect(session.schedules.every((item) => item.target.type === "agent")).toBe(true);

    const explicit = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, {
      name: "显式新建",
      prompt: "仍然新建",
      cadence: { type: "cron", expression: "0 10 * * *", timezone: "Asia/Shanghai" },
      target: { type: "new-agent", config: { provider: "omp/viate/grok-4.7", cwd: "/work/explicit" } },
    });
    expect(explicit.status).toBe(201);
    expect((await explicit.json() as { schedule: ScheduleSummaryDto }).schedule.target).toMatchObject({
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/explicit" },
    });

    const offlineAgent = await human(desk, auth, "POST", `/api/connections/${offline}/schedules`, agentScheduleBody(activeId));
    expect(offlineAgent.status).toBe(409);
    expect((await offlineAgent.json() as { error: { code: string } }).error.code).toBe("not_live");
    expect(session.schedules.filter((item) => item.target.type === "new-agent").map((item) => item.name)).toEqual(["显式新建"]);
  });

  it("rejects an illegal or unavailable agent target without creating a new-agent schedule", async () => {
    const session = new FakeSession();
    const activeId = "11111111-1111-4111-8111-111111111111";
    const archivedId = "33333333-3333-4333-8333-333333333333";
    const deadId = "44444444-4444-4444-8444-444444444444";
    session.agents.push(
      sampleAgent({ id: activeId, title: "早会会话", status: "running" }),
      sampleAgent({ id: archivedId, title: "已归档", status: "idle", archivedAt: "2026-11-01T00:00:00.000Z" }),
      sampleAgent({ id: deadId, title: "不可续", status: "closed", resumable: false }),
    );
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const live = await connect(desk, auth, "在线机", true);
    const before = () => session.schedules.length;

    const cases: Array<{ body: Record<string, unknown>; status: number; code: string }> = [
      { body: { ...agentScheduleBody(activeId), target: { type: "agent" } }, status: 400, code: "bad_target" },
      { body: agentScheduleBody("agt_existing"), status: 400, code: "bad_target" },
      { body: { ...agentScheduleBody(activeId), target: { type: "self", agentId: activeId } }, status: 400, code: "bad_target" },
      { body: { ...agentScheduleBody(activeId), target: { type: "nope", agentId: activeId } }, status: 400, code: "bad_target" },
      { body: { ...agentScheduleBody(activeId), provider: "omp/viate/grok-4.7", cwd: "/work/app" }, status: 400, code: "bad_target" },
      { body: { ...agentScheduleBody(activeId), agentId: activeId }, status: 400, code: "bad_target" },
      {
        body: {
          prompt: "混传",
          cron: "0 9 * * *",
          provider: "omp/viate/grok-4.7",
          cwd: "/work/app",
          target: { type: "new-agent", config: { provider: "omp/cursor/grok-4.7", cwd: "/work/other" } },
        },
        status: 400,
        code: "bad_target",
      },
      {
        body: { ...agentScheduleBody(activeId), target: { type: "agent", agentId: activeId, mcpServers: { folio: { url: "http://folio" } } } },
        status: 400,
        code: "mcp_injection_disabled",
      },
      { body: agentScheduleBody("55555555-5555-4555-8555-555555555555"), status: 404, code: "target_agent_not_found" },
      { body: agentScheduleBody(archivedId), status: 409, code: "target_agent_unavailable" },
      { body: agentScheduleBody(deadId), status: 409, code: "target_agent_unavailable" },
    ];
    for (const item of cases) {
      const response = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, item.body);
      const payload = await response.json() as { error: { code: string; message: string } };
      expect(response.status, payload.error.message).toBe(item.status);
      expect(payload.error.code).toBe(item.code);
      expect(payload.error.code).not.toBe("daemon_capability");
      expect(payload.error.message).not.toContain("结果未知");
      expect(before()).toBe(0);
    }

    const refresh = vi.spyOn(session, "refreshAgent").mockRejectedValue(new Error("refresh timed out"));
    const checked = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, agentScheduleBody(activeId));
    const checkedBody = await checked.json() as { error: { code: string; message: string } };
    expect(checked.status).toBe(502);
    expect(checkedBody.error.code).toBe("target_agent_check_failed");
    expect(checkedBody.error.message).toContain("未创建");
    expect(checkedBody.error.message).not.toContain("结果未知");
    expect(checkedBody.error.code).not.toBe("schedule_timeout");
    expect(session.schedules).toHaveLength(0);
    refresh.mockRestore();

    const refused = vi.spyOn(session, "createSchedule").mockRejectedValue(new Error("daemon refused this agent"));
    const rejected = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, agentScheduleBody(activeId));
    expect(rejected.status).toBe(502);
    expect((await rejected.json() as { error: { code: string } }).error.code).not.toBe("daemon_capability");
    expect(session.schedules).toHaveLength(0);
    expect(refused).toHaveBeenCalledTimes(1);
    refused.mockRestore();

    const timedOut = vi.spyOn(session, "createSchedule").mockRejectedValue(Object.assign(new Error("schedule/create timed out"), { name: "TimeoutError" }));
    const timeout = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, agentScheduleBody(activeId));
    const timeoutBody = await timeout.json() as { error: { code: string; message: string } };
    expect(timeout.status).toBe(504);
    expect(timeoutBody.error.code).toBe("schedule_timeout");
    expect(timeoutBody.error.message).toContain("结果未知");
    expect(timedOut).toHaveBeenCalledTimes(1);
    expect(session.schedules).toHaveLength(0);
    timedOut.mockRestore();

    const moved = vi.spyOn(session, "refreshAgent").mockImplementation(async (agentId) => {
      const agent = session.agents.find((item) => item.id === agentId) ?? null;
      const current = desk.store.connections.getConnection(live);
      if (current) desk.store.connections.updateConnection(live, { endpoint_generation: current.endpoint_generation + 1, updated_at: "2026-12-07T00:00:00.000Z" });
      return agent;
    });
    const drifted = await human(desk, auth, "POST", `/api/connections/${live}/schedules`, agentScheduleBody(activeId));
    expect(drifted.status).toBe(409);
    expect((await drifted.json() as { error: { message: string } }).error.message).toContain("未创建");
    expect(session.schedules).toHaveLength(0);
    moved.mockRestore();

    const admin = await issueToken(desk, auth, "管家");
    const bearer = await desk.app.request(`http://localhost/api/connections/${live}/schedules`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify(agentScheduleBody(activeId)),
    });
    expect(bearer.status).toBe(401);
    expect(session.schedules).toHaveLength(0);
  });

  it("keeps an existing agent target through edits and failed logs, and refuses target changes", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "folio-host-pw-991";
    const live = await connect(desk, auth, "机密机", true, password);
    const agentId = "66666666-6666-4666-8666-666666666666";
    session.schedules.push({
      ...agentSchedule(),
      id: "sch_bound",
      target: { type: "agent", agentId },
      runs: [{
        id: "srun_fail",
        scheduledFor: "2026-11-26T01:00:00.000Z",
        startedAt: "2026-11-26T01:00:00.000Z",
        endedAt: "2026-11-26T01:01:00.000Z",
        status: "failed",
        agentId,
        workspaceId: null,
        output: `输出 ${password}`,
        error: `失败 ${password}`,
      }],
    });
    session.schedules.push(agentSchedule());

    const detail = await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_bound`);
    expect(detail.status).toBe(200);
    const shown = (await detail.json() as { schedule: ScheduleDetailDto }).schedule;
    expect(shown.target).toEqual({ type: "agent", agentId });
    expect(JSON.stringify(shown)).not.toContain(password);
    const logs = await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_bound/logs`);
    const runs = (await logs.json() as { runs: ScheduleRunDto[] }).runs;
    expect(runs[0]).toMatchObject({ status: "failed" });
    expect(runs[0]?.error).not.toContain(password);
    expect(JSON.stringify(runs)).toContain("[REDACTED]");

    const legacy = await human(desk, auth, "GET", `/api/connections/${live}/schedules/sch_agent`);
    expect(legacy.status).toBe(200);
    expect((await legacy.json() as { schedule: ScheduleDetailDto }).schedule.target).toEqual({ type: "agent", agentId: "agt_existing" });

    for (const body of [
      { target: { type: "new-agent", config: { provider: "omp", cwd: "/work/app" } } },
      { agentId: "77777777-7777-4777-8777-777777777777" },
      { targetType: "new-agent" },
    ]) {
      const rejected = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/sch_bound`, body);
      expect(rejected.status).toBe(400);
      expect((await rejected.json() as { error: { code: string; message: string } }).error.code).toBe("bad_target");
    }
    expect(session.schedules.find((item) => item.id === "sch_bound")?.target).toEqual({ type: "agent", agentId });

    const patched = await human(desk, auth, "PATCH", `/api/connections/${live}/schedules/sch_bound`, {
      name: "改名",
      prompt: "改提示",
      cadence: { type: "cron", expression: "15 8 * * *", timezone: "Asia/Shanghai" },
      maxRuns: 2,
      expiresAt: "2026-12-31T00:00:00Z",
    });
    expect(patched.status).toBe(200);
    expect((await patched.json() as { schedule: ScheduleSummaryDto }).schedule.target).toEqual({ type: "agent", agentId });
    const stored = session.schedules.find((item) => item.id === "sch_bound");
    expect(stored).toMatchObject({
      name: "改名",
      prompt: "改提示",
      maxRuns: 2,
      target: { type: "agent", agentId },
    });
    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules/sch_bound/pause`, {})).status).toBe(200);
    expect((await human(desk, auth, "POST", `/api/connections/${live}/schedules/sch_bound/resume`, {})).status).toBe(200);
  });
});

function agentScheduleBody(agentId: string): Record<string, unknown> {
  return {
    name: "早会",
    prompt: "把昨天的结论发回这个会话",
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    maxRuns: 3,
    expiresAt: "2026-12-31T09:00:00+08:00",
    runOnCreate: false,
    target: { type: "agent", agentId },
  };
}

function secretSchedule(password: string): ScheduleRecordRaw {
  return {
    id: "sch_secret",
    name: "带密钥",
    prompt: `请使用 ${password}`,
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: {
      type: "new-agent",
      config: {
        provider: "omp",
        model: "viate/grok-4.7",
        cwd: "/work/app",
        title: `标题 ${password}`,
        systemPrompt: `系统 ${password}`,
        providerOptions: { token: password },
        mcpServers: {
          secretSvc: {
            headers: { Authorization: "Bearer raw-super-secret" },
            env: { API_KEY: "raw-env-secret" },
            url: "https://user:pass@mcp.example/hook?token=abc-token-991&key=key-value-991&safe=1",
            args: ["--flag", "https://user:pass@mcp.example/hook?token=abc-token-991"],
            note: `备注 ${password}`,
          },
        },
      },
    },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [{
      id: "srun_secret",
      scheduledFor: "2026-11-26T01:00:00.000Z",
      startedAt: "2026-11-26T01:00:00.000Z",
      endedAt: "2026-11-26T01:01:00.000Z",
      status: "failed",
      agentId: null,
      workspaceId: null,
      output: `输出里有 ${password}`,
      error: `失败 ${password}`,
    }],
  };
}

function assertRedacted(packed: string): void {
  expect(packed).not.toContain("raw-super-secret");
  expect(packed).not.toContain("raw-env-secret");
  expect(packed).not.toContain("abc-token-991");
  expect(packed).not.toContain("key-value-991");
  expect(packed).not.toContain("user:pass@");
  expect(packed).not.toContain("folio-host-pw-991");
}

async function start(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string; session: FakeSession }> {
  const desk = await boot({ session });
  opened.push(desk);
  return desk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, watch: boolean, password?: string, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const created = await human(desk, auth, "POST", "/api/connections", {
    name,
    url,
    ...(password ? { password } : {}),
  });
  expect(created.status).toBe(201);
  const id = (await created.json() as { connection: { id: string } }).connection.id;
  if (watch) expect((await human(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return (await response.json() as { secret: string }).secret;
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json() as Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> } }>;
}

function nestedSecretSchedule(password: string): ScheduleRecordRaw {
  const config = {
    provider: "omp",
    model: `viate/${password}`,
    cwd: `/work/${password}/app`,
    providerOptions: { apiKey: "raw-opt-secret" },
    featureValues: { token: "raw-feature-secret" },
    mcpServers: {
      [`svc-${password}`]: {
        nested: {
          headers: { "X-Api": "raw-nested-header" },
          env: { DB_PASS: "raw-nested-env" },
        },
        args: ["--url", "https://onlyuser@host.test/mcp?key=raw-query-key"],
      },
    },
  };
  return {
    id: "sch_nested",
    name: `早报-${password}`,
    prompt: "普通提示",
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: { type: "new-agent", config },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [{
      id: "srun_nested",
      scheduledFor: "2026-11-26T01:00:00.000Z",
      startedAt: "2026-11-26T01:00:00.000Z",
      endedAt: "2026-11-26T01:01:00.000Z",
      status: "failed",
      agentId: null,
      workspaceId: null,
      output: "https://onlyuser@host.test/out?token=raw-run-token",
      error: `失败 ${password}`,
    }],
  };
}

function agentSchedule(): ScheduleRecordRaw {
  return {
    id: "sch_agent",
    name: "旧会话",
    prompt: "不要改提示",
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: { type: "agent", agentId: "agt_existing" },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
  };
}

function arraySecretSchedule(password: string): ScheduleRecordRaw {
  return {
    id: "sch_array",
    name: `名称 ${password}`,
    prompt: `提示 ${password}`,
    cadence: { type: "cron", expression: `0 9 * * * ${password}`, timezone: `Area/${password}` },
    target: {
      type: "new-agent",
      config: {
        provider: `prov-${password}`,
        model: `model-${password}`,
        cwd: `/work/${password}`,
        modeId: `mode-${password}`,
        thinkingOptionId: `think-${password}`,
        title: `标题 ${password}`,
        systemPrompt: `系统 ${password}`,
        mcpServers: {
          arraySvc: {
            type: "http",
            command: "echo",
            url: "https://mcp.example/hook",
            args: ["--flag", "plain-arg"],
            headers: [{ name: "X-Token", value: "array-secret-val" }, ["X-Pair", "array-secret-val"], "Authorization: Bearer array-bearer-val"],
            env: [["API_KEY", "array-env-val"]],
            note: `备注 ${password}`,
          },
        },
      },
    },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [{
      id: "srun_array",
      scheduledFor: "2026-11-26T01:00:00.000Z",
      startedAt: "2026-11-26T01:00:00.000Z",
      endedAt: "2026-11-26T01:01:00.000Z",
      status: "failed",
      agentId: null,
      workspaceId: null,
      output: "普通输出",
      error: null,
    }],
  };
}

function agentSecretSchedule(password: string): ScheduleRecordRaw {
  return {
    id: "sch_agent_secret",
    name: "会话",
    prompt: "普通会话提示",
    cadence: { type: "cron", expression: "15 8 * * *" },
    target: { type: "agent", agentId: `agt-${password}` },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
  };
}

function assertHeaderEnvRedacted(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertHeaderEnvRedacted(item);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "headers" || key === "env") && child && typeof child === "object" && !Array.isArray(child)) {
      for (const entry of Object.values(child as Record<string, unknown>)) expect(entry).toBe("[redacted]");
    }
    assertHeaderEnvRedacted(child);
  }
}

function scheduleSummary(id: string, prompt: string): Record<string, unknown> {
  return {
    id,
    name: prompt,
    prompt,
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: { type: "new-agent", config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app" } },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: "2026-11-27T01:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
  };
}

async function aggregateHost(mode: "healthy" | "invalid" | "silent"): Promise<{ url: string; close: () => Promise<void> }> {
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "status", payload: { status: "server_info", protocolVersion: 1, serverId: `srv_${mode}`, features: {} } },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        socket.send(JSON.stringify({ type: "pong", payload: { requestId: payload.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() } }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const reply = (type: string, payload: Record<string, unknown>) => {
        // The SDK waiter is real wall-clock I/O on this socket; a fake timer would not deliver the frame.
        setTimeout(() => socket.send(JSON.stringify({ type: "session", message: { type, payload } })), 15);
      };
      if (inner.type === "fetch_agents_request") {
        reply("fetch_agents_response", {
          requestId,
          subscriptionId: "sub_agg",
          entries: [],
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        });
        return;
      }
      if (inner.type === "subscription.release.request") {
        reply("subscription.release.response", { requestId, subscriptionId: String(inner.subscriptionId ?? "sub_agg") });
        return;
      }
      if (inner.type !== "schedule/list" || mode === "silent") return;
      if (mode === "invalid") {
        reply("schedule/list/response", { requestId, error: null });
        return;
      }
      reply("schedule/list/response", {
        requestId,
        schedules: [scheduleSummary("sch_real_a", "alpha"), scheduleSummary("sch_real_b", "beta")],
        error: null,
      });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    close: async () => {
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
