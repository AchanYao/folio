import { describe, expect, it } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { OfficialSession } from "../server/paseo/official.js";
import { normalizeAgent } from "../server/paseo/normalize.js";

const timestamp = "2026-12-17T07:15:23.892Z";

function rawAgent(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "agt_closed",
    provider: "omp",
    cwd: "/work/app",
    model: "viate/grok-4.7",
    updatedAt: timestamp,
    status: "closed",
    activeTurn: null,
    pendingPermissions: [],
    persistence: { provider: "omp", sessionId: "private-session" },
    ...patch,
  };
}

type Entry = { item: Record<string, unknown>; turnId?: string };

function entry(item: Record<string, unknown>, turnId = "turn-2"): Entry {
  return { item, turnId };
}

function inspect(pagePatch: Record<string, unknown>, entries: Entry[], snapshotPatch: Partial<NormalizedAgent> = {}) {
  const page = {
    agentId: "agt_closed",
    agent: rawAgent(),
    entries,
    hasOlder: false,
    hasNewer: false,
    gap: false,
    staleCursor: false,
    ...pagePatch,
  };
  const requests: unknown[] = [];
  const client = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async (request: unknown) => {
            requests.push(request);
            return page;
          },
        },
      }),
    },
  };
  const session = new OfficialSession(client as never);
  const snapshot = normalizeAgent(page.agent as never);
  const result = session.inspectClosedTurn("agt_closed", { ...snapshot, ...snapshotPatch });
  return { result, requests };
}

const prompt = (text = "do the work") => entry({ type: "user_message", text });

describe("closed turn timeline inspection", () => {
  it("reports an interrupted turn with the running tool identity and command", async () => {
    const { result, requests } = inspect({}, [
      entry({ type: "user_message", text: "previous" }, "turn-1"),
      entry({ type: "assistant_message", text: "previous reply" }, "turn-1"),
      prompt(),
      entry({ type: "reasoning", text: "thinking" }),
      entry({
        type: "tool_call",
        callId: "call_1",
        name: "bash",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm run typecheck > /tmp/out.log 2>&1" },
      }),
    ]);
    await expect(result).resolves.toEqual({
      kind: "interrupted",
      runningTools: [{ name: "bash", detailType: "shell", command: "npm run typecheck > /tmp/out.log 2>&1" }],
      loadingCompaction: false,
    });
    expect(requests).toEqual([{ direction: "tail", limit: 32, wholeTurns: true }]);
  });

  it("extracts bounded targets for write, fetch, search, plan and mcp tool calls", async () => {
    const { result } = inspect({}, [
      prompt(),
      entry({ type: "tool_call", name: "edit_file", status: "running", detail: { type: "edit", filePath: "/work/app/a.ts" } }),
      entry({ type: "tool_call", name: "fetch", status: "running", detail: { type: "fetch", url: "https://example.com/x" }, mcp: { serverId: "web" } }),
      entry({ type: "tool_call", name: "grep", status: "running", detail: { type: "search", query: "needle" } }),
      entry({ type: "tool_call", name: "update_plan", status: "running", detail: { type: "plan", text: "step 1" } }),
      entry({ type: "tool_call", name: "get_task_context", status: "running", detail: { type: "unknown", input: {} }, mcp: { serverId: "folio" } }),
    ]);
    await expect(result).resolves.toEqual({
      kind: "interrupted",
      runningTools: [
        { name: "edit_file", detailType: "edit", target: "/work/app/a.ts" },
        { name: "fetch", detailType: "fetch", target: "https://example.com/x", mcp: true },
        { name: "grep", detailType: "search", target: "needle" },
        { name: "update_plan", detailType: "plan", target: "step 1" },
        { name: "get_task_context", detailType: "unknown", mcp: true },
      ],
      loadingCompaction: false,
    });
  });

  it("recognizes a completed reply and an error as finished turns", async () => {
    await expect(inspect({}, [
      prompt(),
      entry({ type: "tool_call", name: "bash", status: "completed", detail: { type: "shell", command: "ls" } }),
      entry({ type: "assistant_message", text: "all done" }),
    ]).result).resolves.toEqual({ kind: "finished", lastMessage: "all done" });
    await expect(inspect({}, [
      prompt(),
      entry({ type: "error", message: "provider failed" }),
    ]).result).resolves.toEqual({ kind: "finished", lastMessage: null });
  });

  it.each([
    ["stopped after the opener", [entry({ type: "user_message", text: "go" })]],
    ["stopped in reasoning", [entry({ type: "user_message", text: "go" }), entry({ type: "reasoning", text: "..." })]],
    ["stopped after a completed tool", [entry({ type: "user_message", text: "go" }), entry({ type: "tool_call", name: "bash", status: "completed", detail: { type: "shell", command: "npm test" } })]],
    ["empty trailing assistant message", [entry({ type: "user_message", text: "go" }), entry({ type: "assistant_message", text: "   " })]],
  ])("treats a turn tail that ended without a final reply as interrupted (%s)", async (_label, entries) => {
    await expect(inspect({}, entries).result).resolves.toEqual({ kind: "interrupted", runningTools: [], loadingCompaction: false });
  });

  it("reports a loading compaction as an interrupted turn", async () => {
    await expect(inspect({}, [
      prompt(),
      entry({ type: "reasoning", text: "thinking" }),
      entry({ type: "compaction", status: "loading" }),
    ]).result).resolves.toEqual({ kind: "interrupted", runningTools: [], loadingCompaction: true });
  });

  it.each([
    ["gap", { gap: true }, "gap"],
    ["stale cursor", { staleCursor: true }, "gap"],
  ] as const)("marks an unverifiable tail as unverified (%s)", async (_label, pagePatch, reason) => {
    await expect(inspect(pagePatch, [prompt(), entry({ type: "assistant_message", text: "done" })]).result)
      .resolves.toEqual({ kind: "unverified", reason });
  });

  it("marks missing entry markers as unverified", async () => {
    await expect(inspect({}, []).result).resolves.toEqual({ kind: "unverified", reason: "empty" });
    await expect(inspect({}, [entry({ type: "assistant_message", text: "done" })]).result)
      .resolves.toEqual({ kind: "unverified", reason: "no_user_message" });
  });

  it("asks for a retry when the snapshot drifted or a newer page exists", async () => {
    const entries = [prompt(), entry({ type: "assistant_message", text: "done" })];
    await expect(inspect({}, entries, { updatedAt: "2026-12-17T07:15:24.000Z" }).result).resolves.toEqual({ kind: "retry" });
    await expect(inspect({}, entries, { resumable: false }).result).resolves.toEqual({ kind: "retry" });
    await expect(inspect({ hasNewer: true }, entries).result).resolves.toEqual({ kind: "retry" });
    await expect(inspect({ agent: rawAgent({ archivedAt: timestamp }) }, entries, { archivedAt: null }).result).resolves.toEqual({ kind: "retry" });
    await expect(inspect({ agentId: "agt_other" }, entries).result).resolves.toEqual({ kind: "retry" });
  });

});
