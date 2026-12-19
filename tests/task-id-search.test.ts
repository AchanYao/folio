import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import type { TaskInsert } from "../server/store/tasks.js";
import { authed, bindRunToken, boot, cleanup, login } from "./helpers.js";

const stores: FolioStore[] = [];
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (stores.length) stores.pop()?.close();
  while (opened.length) {
    const item = opened.pop()!;
    await item.close();
    await cleanup(item.root);
  }
});

function newStore(): FolioStore {
  const store = new FolioStore(":memory:");
  stores.push(store);
  store.tasks.ensureDefaultProject();
  return store;
}

function seed(store: FolioStore, overrides: Partial<TaskInsert> & { id: string }): void {
  store.tasks.insertTask(buildTaskRow({
    project_id: DEFAULT_PROJECT_ID,
    title: overrides.id,
    owner_name: "LegacyOwnerSecret",
    reviewer_name: "LegacyReviewerSecret",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }));
}

async function rpc(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await desk.app.request("/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json() as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
  const text = body.result?.content?.[0]?.text ?? "{}";
  return { status: res.status, isError: Boolean(body.result?.isError), data: JSON.parse(text) as { tasks?: Array<{ id: string }> } };
}

describe("store task ID search, ranking, and LIKE escaping", () => {
  it("matches full IDs, tsk_ prefixes, and bare >=6-char suffix fragments across cases and whitespace", () => {
    const store = newStore();
    seed(store, { id: "tsk_SampleId9xK2", status: "backlog", updated_at: "2026-01-01T00:00:00.000Z" });
    seed(store, { id: "tsk_Ab-CdEfGh123", status: "in_progress", updated_at: "2026-01-02T00:00:00.000Z" });
    seed(store, { id: "tsk_Foo_BarBaz1_", status: "done", updated_at: "2026-01-03T00:00:00.000Z" });
    seed(store, { id: "tsk_closedOne12", status: "closed", updated_at: "2026-01-04T00:00:00.000Z" });

    expect(store.tasks.listTasks({ q: "tsk_SampleId9xK2" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "  tsk_sampleid9xk2  " }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "TSK_SAMPLEID9XK2" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "tsk_S" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "tsk_Samp" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "tsk_Foo_BarBaz1_" }).map((t) => t.id)).toEqual(["tsk_Foo_BarBaz1_"]);
    expect(store.tasks.listTasks({ q: "SampleId9xK2" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "sample" }).map((t) => t.id)).toEqual(["tsk_SampleId9xK2"]);
    expect(store.tasks.listTasks({ q: "CdEfGh123" }).map((t) => t.id)).toEqual(["tsk_Ab-CdEfGh123"]);
    expect(store.tasks.listTasks({ q: "closedOne12" }).map((t) => t.id)).toEqual(["tsk_closedOne12"]);
    expect(store.tasks.listTasks({ q: "   " }).map((t) => t.id)).toEqual([
      "tsk_closedOne12",
      "tsk_Foo_BarBaz1_",
      "tsk_Ab-CdEfGh123",
      "tsk_SampleId9xK2",
    ]);
  });

  it("ranks exact ID above case-insensitive exact, bare suffix, fragment, and text mentions", () => {
    const store = newStore();
    seed(store, {
      id: "tsk_AbCdEf123456",
      title: "Older target task",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    seed(store, {
      id: "tsk_xxAbCdEf123456",
      title: "Fragment match task",
      updated_at: "2026-01-02T00:00:00.000Z",
    });
    seed(store, {
      id: "tsk_newerRef1111",
      title: "Newer referencing task",
      description: "Follows up on tsk_AbCdEf123456 and AbCdEf123456",
      updated_at: "2026-01-10T00:00:00.000Z",
    });
    seed(store, {
      id: "tsk_newestNext22",
      title: "Newest nextAction mention",
      next_action: "Check feat/tsk_AbCdEf123456-branch",
      updated_at: "2026-01-11T00:00:00.000Z",
    });

    // Exact full ID beats newer description/next_action mentions.
    expect(store.tasks.listTasks({ q: "tsk_AbCdEf123456" }).map((t) => t.id)).toEqual([
      "tsk_AbCdEf123456",
      "tsk_newestNext22",
      "tsk_newerRef1111",
    ]);

    // Case-insensitive full ID still beats newer mentions.
    expect(store.tasks.listTasks({ q: "tsk_abcdef123456" }).map((t) => t.id)).toEqual([
      "tsk_AbCdEf123456",
      "tsk_newestNext22",
      "tsk_newerRef1111",
    ]);

    // Bare suffix ranks exact bare suffix (2) > fragment (3) > text mentions (4, newest first).
    expect(store.tasks.listTasks({ q: "AbCdEf123456" }).map((t) => t.id)).toEqual([
      "tsk_AbCdEf123456",
      "tsk_xxAbCdEf123456",
      "tsk_newestNext22",
      "tsk_newerRef1111",
    ]);

    // Bare "tsk_" matches all tsk_ tasks without overriding updated_at order.
    expect(store.tasks.listTasks({ q: "tsk_" }).map((t) => t.id)).toEqual([
      "tsk_newestNext22",
      "tsk_newerRef1111",
      "tsk_xxAbCdEf123456",
      "tsk_AbCdEf123456",
    ]);

    // Non-ID query ("task" matches default project name "folio-task") keeps updated_at DESC order unchanged.
    expect(store.tasks.listTasks({ q: "task" }).map((t) => t.id)).toEqual([
      "tsk_newestNext22",
      "tsk_newerRef1111",
      "tsk_xxAbCdEf123456",
      "tsk_AbCdEf123456",
    ]);
  });

  it("does not false-match short words or legacy owner/reviewer columns", () => {
    const store = newStore();
    seed(store, { id: "tsk_ui1id2db3pr4", title: "Neutral task", description: "Clean copy", next_action: "None" });
    seed(store, { id: "tsk_ab1234567890", title: "Another neutral task" });

    for (const q of ["ts", "tsk", "ui", "id", "db", "pr", "1", "ab123", "LegacyOwnerSecret", "LegacyReviewerSecret"]) {
      expect(store.tasks.listTasks({ q }), q).toEqual([]);
    }
  });

  it("escapes %, _, and backslash literally in SQLite LIKE queries", () => {
    const store = newStore();
    seed(store, { id: "tsk_pct", title: "Reach 100% coverage", description: "alpha_beta", next_action: "dir\\file" });
    seed(store, { id: "tsk_plain", title: "Reach 1000 coverage", description: "alphaXbeta", next_action: "dirXfile" });
    seed(store, { id: "tsk_a_b_c_", title: "Underscore ID" });
    seed(store, { id: "tsk_axbxcx", title: "Alpha ID" });
    seed(store, { id: "tsk_six______end", title: "Six underscores ID" });

    expect(store.tasks.listTasks({ q: "100%" }).map((t) => t.id)).toEqual(["tsk_pct"]);
    expect(store.tasks.listTasks({ q: "alpha_beta" }).map((t) => t.id)).toEqual(["tsk_pct"]);
    expect(store.tasks.listTasks({ q: "dir\\file" }).map((t) => t.id)).toEqual(["tsk_pct"]);
    expect(store.tasks.listTasks({ q: "tsk_a_b_c_" }).map((t) => t.id)).toEqual(["tsk_a_b_c_"]);
    expect(store.tasks.listTasks({ q: "______" }).map((t) => t.id)).toEqual(["tsk_six______end"]);
  });
});

describe("API consistency and stage-token isolation for task ID search", () => {
  it("returns identical ranked results on human REST, admin REST, and admin MCP while keeping stage tokens isolated", async () => {
    const desk = await boot();
    opened.push({ root: desk.root, close: desk.close });
    const auth = await login(desk.app, desk.passphrase);
    const tokenRes = await desk.app.request("/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Search admin" }),
    }));
    expect(tokenRes.status).toBe(201);
    const { secret: adminToken } = await tokenRes.json() as { secret: string };

    desk.store.tasks.ensureDefaultProject();
    seed(desk.store, { id: "tsk_Target0001", title: "Target", updated_at: "2026-01-01T00:00:00.000Z" });
    seed(desk.store, { id: "tsk_Referrer02", title: "Referrer", description: "See tsk_Target0001", updated_at: "2026-01-05T00:00:00.000Z" });

    for (const q of ["  tsk_target0001  ", "Target0001", "tsk_Target"]) {
      const humanRes = await desk.app.request(`/api/tasks?q=${encodeURIComponent(q)}`, authed(auth));
      const humanIds = ((await humanRes.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);

      const agentRes = await desk.app.request(`/api/agent/v1/tasks?q=${encodeURIComponent(q)}`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const agentIds = ((await agentRes.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);

      const mcpRes = await rpc(desk, adminToken, "list_tasks", { q });
      const mcpIds = mcpRes.data.tasks?.map((t) => t.id) ?? [];

      expect(humanIds, q).toEqual(["tsk_Target0001", "tsk_Referrer02"]);
      expect(agentIds, q).toEqual(humanIds);
      expect(mcpIds, q).toEqual(humanIds);
    }

    // Stage token must still only see its own task, never cross-task q results.
    const templateRes = await desk.app.request("/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Single human stage",
        stages: [{ name: "Review", kind: "human_only", position: 0, promptTemplate: "" }],
      }),
    }));
    expect(templateRes.status).toBe(201);
    const { template } = await templateRes.json() as { template: { id: string } };
    const startRes = await desk.app.request("/api/tasks/tsk_Referrer02/start", authed(auth, {
      method: "POST",
      body: JSON.stringify({ templateId: template.id }),
    }));
    expect(startRes.status).toBe(200);
    const runId = desk.store.tasks.getTask("tsk_Referrer02")!.current_run_id!;
    const stageToken = bindRunToken(desk.store, runId);
    const stageRes = await desk.app.request("/api/agent/v1/tasks?q=tsk_Target0001", {
      headers: { authorization: `Bearer ${stageToken}` },
    });
    expect(stageRes.status).toBe(200);
    const stageIds = ((await stageRes.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);
    expect(stageIds).toEqual(["tsk_Referrer02"]);
  });
});
