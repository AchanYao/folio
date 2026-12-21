// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFreeSessionArchive, type BoardArchiveResult } from "../client/src/features/board/use-free-session-archive.js";
import { api } from "../client/src/lib/api.js";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import { sampleAgent } from "./helpers.js";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function connection(agents: AgentViewDto[]): ConnectionDto {
  return {
    id: "con_a", name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, modelCatalog: null,
    agents,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({ id: "free-1", title: "空闲会话", status: "idle", ...patch }),
    snapshot: "live", execution: "idle", label: "空闲", activeStageBinding: null,
    paseoUrl: "https://paseo.example/h/srv_a/agent/free-1",
    ...extra,
  };
}

function archiveError(code: string, zh: string, en: string, status: number) {
  return Response.json({
    error: {
      code, message: zh,
      translations: { "zh-CN": { message: zh }, en: { message: en } },
    },
  }, { status });
}

async function mountHook(initial: ConnectionDto[]) {
  let run!: (connectionId: string, agentId: string) => Promise<BoardArchiveResult>;
  let current = initial;
  const applied: ConnectionDto[][] = [];
  const expired = vi.fn();
  const applyMutation = (update: (rows: ConnectionDto[]) => ConnectionDto[]) => {
    current = update(current);
    applied.push(current);
  };
  function Probe() {
    run = useFreeSessionArchive({ applyMutation, onExpired: expired });
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(Probe)));
  return { run, applied, expired, current: () => current };
}

describe("free session archive request hook", () => {
  it("posts once and immediately marks the connection snapshot archived", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      ok: true, connectionId: "con_a", agentId: "free-1", archivedAt: "2026-03-01T00:00:00.000Z", alreadyArchived: false,
    }));
    vi.stubGlobal("fetch", fetchMock);
    api.csrf = "csrf";
    const probe = await mountHook([connection([agent()])]);
    let result!: BoardArchiveResult;
    await act(async () => {
      result = await probe.run("con_a", "free-1");
    });
    expect(result).toEqual({ ok: true, alreadyArchived: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/connections/con_a/agents/free-1/archive");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-desk-csrf")).toBe("csrf");
    expect(probe.applied).toHaveLength(1);
    expect(probe.current()[0]?.agents[0]?.archivedAt).toBe("2026-03-01T00:00:00.000Z");
    expect(probe.expired).not.toHaveBeenCalled();
  });

  it("returns alreadyArchived and still updates the snapshot", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ok: true, connectionId: "con_a", agentId: "free-1", archivedAt: "2026-01-01T00:00:00.000Z", alreadyArchived: true,
    })));
    const probe = await mountHook([connection([agent()])]);
    let result!: BoardArchiveResult;
    await act(async () => {
      result = await probe.run("con_a", "free-1");
    });
    expect(result).toEqual({ ok: true, alreadyArchived: true });
    expect(probe.current()[0]?.agents[0]?.archivedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("refreshes connections once on 404/409 and surfaces bilingual server copy", async () => {
    const updated = [connection([agent({ status: "running" }, { execution: "running" })]), connection([])];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") return archiveError("session_not_archivable", "只有空闲等待的会话可以归档。", "Only idle sessions can be archived.", 409);
      if (url === "/api/connections") return Response.json({ connections: updated });
      return Response.json({}, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const probe = await mountHook([connection([agent()])]);
    let result!: BoardArchiveResult;
    await act(async () => {
      result = await probe.run("con_a", "free-1");
    });
    expect(result).toMatchObject({
      ok: false, status: 409, code: "session_not_archivable", refreshFailed: false,
      message: { "zh-CN": "只有空闲等待的会话可以归档。", en: "Only idle sessions can be archived." },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const posts = fetchMock.mock.calls.filter(([, init]) => {
      const request = init as RequestInit | undefined;
      return request?.method === "POST";
    });
    expect(posts).toHaveLength(1);
    expect(probe.current()).toEqual(updated);
    expect(probe.expired).not.toHaveBeenCalled();
  });

  it("marks refreshFailed when the follow-up connection read fails", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") return archiveError("session_already_bound", "这个会话已经绑在一个未结束的阶段上。", "This session is already bound to an open stage.", 409);
      return archiveError("internal", "服务器内部错误。", "Internal server error.", 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    const probe = await mountHook([connection([agent()])]);
    let result!: BoardArchiveResult;
    await act(async () => {
      result = await probe.run("con_a", "free-1");
    });
    expect(result).toMatchObject({ ok: false, status: 409, refreshFailed: true });
    expect(probe.applied).toHaveLength(0);
  });

  it("expires the session on 401 and does not refresh or retry on 5xx", async () => {
    const posts: number[] = [];
    let fail: () => Response = () => archiveError("unauthorized", "请重新登录。", "Sign in again.", 401);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "POST") return Response.json({}, { status: 500 });
      posts.push(1);
      return fail();
    });
    vi.stubGlobal("fetch", fetchMock);
    const probe = await mountHook([connection([agent()])]);
    let unauthorized!: BoardArchiveResult;
    await act(async () => {
      unauthorized = await probe.run("con_a", "free-1");
    });
    expect(unauthorized).toMatchObject({ ok: false, status: 401 });
    expect(probe.expired).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fail = () => archiveError("internal", "服务器内部错误。", "Internal server error.", 500);
    let serverError!: BoardArchiveResult;
    await act(async () => {
      serverError = await probe.run("con_a", "free-1");
    });
    expect(serverError).toMatchObject({ ok: false, status: 500, code: "internal" });
    if (serverError.ok) throw new Error("expected failure result");
    expect(serverError.refreshFailed).toBe(false);
    expect(posts).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});