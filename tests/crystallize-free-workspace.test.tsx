// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDto } from "../shared/dto/task.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { WorkspaceAgentItemDto } from "../shared/dto/workspace-controls.js";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { evaluateModeAEligibility } from "../client/src/features/crystallize/mode-eligibility.js";
import { useCrystallize } from "../client/src/features/crystallize/use-crystallize.js";
import { CrystallizePreviewBar } from "../client/src/features/crystallize/crystallize-preview-bar.js";
import { CrystallizeUndoBar } from "../client/src/features/crystallize/crystallize-undo-bar.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;

const baseProject: ProjectDto = {
  id: "prj_1",
  name: "Folio",
  isDefault: true,
  summary: "",
  defaultTemplateId: "tpl_1",
  defaultConnectionId: "con_1",
  defaultCwd: "/repo/app",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  worktreeBase: null,
  worktreeEnabled: true,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
};

const baseTemplate: WorkflowTemplateDto = {
  id: "tpl_1",
  name: "Standard",
  description: "",
  catalogConnectionId: "con_1",
  maxRejects: 3,
  rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  stages: [{
    id: "stg_1",
    templateId: "tpl_1",
    position: 0,
    name: "Implement",
    kind: "agent",
    promptTemplate: "Do work",
    connectionId: "con_1",
    cwd: "/repo/app",
    provider: "codex/gpt",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: true,
    autoAdvance: true,
    delaySeconds: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentDispatch: false,
    hostWeight: null,
    resourceClaims: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }],
};

function makeAgent(patch: Partial<WorkspaceAgentItemDto> = {}): WorkspaceAgentItemDto {
  const { managedTask = null, ...agentPatch } = patch;
  return {
    ...sampleAgent({
      id: "agt_1",
      title: "SSE reconnect fix",
      provider: "codex",
      model: "gpt-5",
      status: "idle",
      cwd: "/repo/app",
      workspaceId: "ws_1",
      branch: "main",
      isWorktree: false,
      mainRepoRoot: null,
      resumable: true,
      archivedAt: null,
      pendingPermissions: [],
      labels: {},
      updatedAt: "2026-12-31T00:00:00.000Z",
      ...agentPatch,
    }),
    managedTask,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("evaluateModeAEligibility", () => {
  it("discloses worktree freeze when ordinary directory matches isolateWorkspace stage", () => {
    const res = evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ cwd: "/repo/app", isWorktree: false }),
      project: baseProject,
      template: baseTemplate,
    });
    expect(res).toEqual({
      eligible: true,
      worktreeEnabled: false,
      freezesWorktree: true,
      firstStageName: "Implement",
    });
  });

  it("uses worktreeEnabled=true without freeze for matching worktree session", () => {
    const res = evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ cwd: "/repo/wt-1", isWorktree: true, mainRepoRoot: "/repo" }),
      project: baseProject,
      template: baseTemplate,
    });
    expect(res).toEqual({
      eligible: true,
      worktreeEnabled: true,
      freezesWorktree: false,
      firstStageName: "Implement",
    });
  });

  it("B5: preserves worktreeEnabled=true when first stage is non-isolated and skips freeze warning when project disables worktree", () => {
    const nonIsolatedTpl: WorkflowTemplateDto = {
      ...baseTemplate,
      stages: [{ ...baseTemplate.stages[0]!, isolateWorkspace: false }],
    };
    expect(evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ cwd: "/repo/app", isWorktree: false }),
      project: { ...baseProject, worktreeEnabled: true },
      template: nonIsolatedTpl,
    })).toEqual({
      eligible: true,
      worktreeEnabled: true,
      freezesWorktree: false,
      firstStageName: "Implement",
    });

    expect(evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ cwd: "/repo/app", isWorktree: false }),
      project: { ...baseProject, worktreeEnabled: false },
      template: baseTemplate,
    })).toEqual({
      eligible: true,
      worktreeEnabled: false,
      freezesWorktree: false,
      firstStageName: "Implement",
    });
  });

  it("falls back to Mode B on incompatible directory, folio-owned label, or pending permissions", () => {
    expect(evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ cwd: "/other/dir" }),
      project: baseProject,
      template: baseTemplate,
    })).toEqual({ eligible: false, reason: "directory_mismatch" });

    expect(evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ labels: { "folio.task_id": "tsk_existing" } }),
      project: baseProject,
      template: baseTemplate,
    })).toEqual({ eligible: false, reason: "owned_by_folio" });

    expect(evaluateModeAEligibility({
      connectionId: "con_1",
      agent: makeAgent({ pendingPermissions: [{ id: "p1", name: "Bash", kind: "tool", title: "Run shell", description: "run" }] }),
      project: baseProject,
      template: baseTemplate,
    })).toEqual({ eligible: false, reason: "pending_permissions" });
  });
});

describe("useCrystallize + Preview + Undo", () => {
  async function mountHarness(opts: {
    agent?: WorkspaceAgentItemDto;
    fetchMock: ReturnType<typeof vi.fn>;
    onRefreshChat?: () => void;
    onTaskChanged?: () => void;
  }) {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", opts.fetchMock);
    const agent = opts.agent ?? makeAgent();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    function Harness() {
      const model = useCrystallize({
        connectionId: "con_1",
        connectionName: "Local",
        workspaceId: "ws_1",
        workspaceTitle: "App",
        workspaceDirectory: agent.cwd,
        hostOnline: true,
        archived: false,
        agent,
        entries: [],
        projects: [baseProject],
        templates: [baseTemplate],
        dispatchEnabled: true,
        onRefreshChat: opts.onRefreshChat ?? (() => undefined),
        onTaskChanged: opts.onTaskChanged,
      });
      return (
        <LanguageProvider>
          <button type="button" data-testid="trigger" onClick={model.toggleOpen}>Open</button>
          <CrystallizePreviewBar model={model} onOpenTask={() => undefined} />
          <CrystallizeUndoBar model={model} agentId={agent.id} managedTaskId={model.undoState?.taskId ?? null} onOpenTask={() => undefined} />
        </LanguageProvider>
      );
    }

    await act(async () => root!.render(<Harness />));
    return host;
  }

  it("rolls back empty draft on confirmed Mode A 4xx failure, but preserves draft on 408/5xx unknown outcome", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const fetch409 = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url });
      if (url === "/api/tasks" && init?.method === "POST") {
        return Response.json({ task: { id: "tsk_draft_1", title: "SSE reconnect fix" } }, { status: 201 });
      }
      if (url.includes("/attach-session")) {
        return Response.json({ error: "busy", code: "session_already_bound" }, { status: 409 });
      }
      if (url === "/api/tasks/tsk_draft_1" && init?.method === "DELETE") {
        return Response.json({ ok: true }, { status: 200 });
      }
      return Response.json({});
    });

    const host = await mountHarness({ fetchMock: fetch409 });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    expect(host.querySelector(".crystallize-warn")).not.toBeNull();
    const confirmBtn = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => confirmBtn.click());
    expect(calls).toEqual([
      { method: "POST", url: "/api/tasks" },
      { method: "POST", url: "/api/tasks/tsk_draft_1/attach-session" },
      { method: "DELETE", url: "/api/tasks/tsk_draft_1" },
    ]);

    await act(async () => root?.unmount());
    root = undefined;
    document.body.replaceChildren();

    // Now simulate 408 timeout (unknown outcome) -> MUST NOT DELETE!
    const calls408: Array<{ method: string; url: string }> = [];
    const fetch408 = vi.fn(async (url: string, init?: RequestInit) => {
      calls408.push({ method: init?.method ?? "GET", url });
      if (url === "/api/tasks" && init?.method === "POST") {
        return Response.json({ task: { id: "tsk_draft_2", title: "SSE reconnect fix" } }, { status: 201 });
      }
      if (url.includes("/attach-session")) {
        return Response.json({ error: "timeout" }, { status: 408 });
      }
      return Response.json({});
    });
    const host2 = await mountHarness({ fetchMock: fetch408 });
    await act(async () => host2.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    const confirmBtn2 = [...host2.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => confirmBtn2.click());
    expect(calls408.some((c) => c.method === "DELETE")).toBe(false);
    expect(host2.querySelector(".crystallize-recovery")).not.toBeNull();
  });

  it("completes Mode A adopt and executes 30s undo cleanly while keeping bar visible when managedTaskId matches", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const onRefreshChat = vi.fn();
    const onTaskChanged = vi.fn();
    const fetchOk = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/tasks" && init?.method === "POST") {
        return Response.json({ task: { id: "tsk_adopt_1", title: "SSE reconnect fix" } }, { status: 201 });
      }
      if (url.includes("/attach-session")) {
        return Response.json({
          task: { id: "tsk_adopt_1", title: "SSE reconnect fix" },
          run: { id: "run_adopt_1" },
          labelSync: { synced: true },
        }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_adopt_1/close") {
        return Response.json({ task: { id: "tsk_adopt_1", status: "closed" }, remoteNotice: { hadActiveAgent: false, remoteStopped: false } });
      }
      return Response.json({});
    });

    const host = await mountHarness({ fetchMock: fetchOk, onRefreshChat, onTaskChanged });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    const confirmBtn = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => confirmBtn.click());

    // Undo bar stays mounted even when managedTaskId === undo.taskId
    const undoBar = host.querySelector(".crystallize-undo-bar")!;
    expect(undoBar).not.toBeNull();
    expect(undoBar.textContent).toContain("30s");

    const undoBtn = undoBar.querySelector<HTMLButtonElement>(".crystallize-undo-actions button")!;
    await act(async () => undoBtn.click());
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      url: "/api/tasks/tsk_adopt_1/close",
      body: { expectedRunId: "run_adopt_1" },
    });
    expect(host.querySelector(".crystallize-undo-bar")).toBeNull();
    expect(onRefreshChat).toHaveBeenCalledTimes(2);
    expect(onTaskChanged).toHaveBeenCalledTimes(2);
  });

  it("retries only /start on Mode B step-3 failure without creating a duplicate task", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let startAttempts = 0;
    const fetchModeB = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url });
      if (url === "/api/tasks" && init?.method === "POST") {
        return Response.json({ task: { id: "tsk_b_1", title: "Other dir" } }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_b_1/associations" && init?.method === "POST") {
        return Response.json({ association: { id: "asc_1" } }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_b_1/start" && init?.method === "POST") {
        startAttempts += 1;
        if (startAttempts === 1) return Response.json({ error: "host busy" }, { status: 503 });
        return Response.json({ task: { id: "tsk_b_1", title: "Other dir", currentRunId: "run_b_1" } }, { status: 200 });
      }
      return Response.json({});
    });

    const host = await mountHarness({
      agent: makeAgent({ cwd: "/elsewhere/repo" }),
      fetchMock: fetchModeB,
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    const startCheck = host.querySelector<HTMLInputElement>(".crystallize-start-check input")!;
    await act(async () => startCheck.click());
    const confirmBtn = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => confirmBtn.click());

    expect(host.querySelector(".crystallize-recovery")).not.toBeNull();
    // B4: form fields and primary confirm button are locked during partialRecovery
    const titleInput = host.querySelector<HTMLInputElement>(".crystallize-title-input")!;
    const confirmLocked = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    expect(titleInput.disabled).toBe(true);
    expect(confirmLocked.disabled).toBe(true);

    const retryBtn = host.querySelector<HTMLButtonElement>(".crystallize-recovery-actions button")!;
    await act(async () => retryBtn.click());

    expect(calls.filter((c) => c.url === "/api/tasks")).toHaveLength(1);
    expect(calls.filter((c) => c.url === "/api/tasks/tsk_b_1/start")).toHaveLength(2);
    expect(host.querySelector(".crystallize-undo-bar")).not.toBeNull();
  });

  it("B6 & I2: isolates in-flight async completion across agent switch, scopes undoConflict to agentId, and shows warning bar when Mode B remote agent remains running", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    let resolveCreate!: (res: Response) => void;
    const fetchControlled = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/tasks" && init?.method === "POST") {
        return new Promise<Response>((resolve) => { resolveCreate = resolve; });
      }
      if (url.includes("/associations")) return Response.json({ association: { id: "asc_9" } }, { status: 201 });
      if (url.includes("/close")) {
        return Response.json({ task: { id: "tsk_m2", status: "closed" }, remoteNotice: { hadActiveAgent: true, remoteStopped: false } });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchControlled);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const agentA = makeAgent({ id: "agt_a", cwd: "/other/a" });
    const agentB = makeAgent({ id: "agt_b", cwd: "/other/b" });

    function Harness({ activeAgent, templates }: { activeAgent: WorkspaceAgentItemDto; templates: WorkflowTemplateDto[] }) {
      const model = useCrystallize({
        connectionId: "con_1",
        connectionName: "Local",
        workspaceId: "ws_1",
        workspaceTitle: "App",
        workspaceDirectory: activeAgent.cwd,
        hostOnline: true,
        archived: false,
        agent: activeAgent,
        entries: [],
        projects: [baseProject],
        templates,
        dispatchEnabled: true,
        onRefreshChat: () => undefined,
      });
      return (
        <LanguageProvider>
          <button type="button" data-testid="trigger" onClick={model.toggleOpen}>Open</button>
          <CrystallizePreviewBar model={model} onOpenTask={() => undefined} />
          <CrystallizeUndoBar model={model} agentId={activeAgent.id} managedTaskId={null} onOpenTask={() => undefined} />
        </LanguageProvider>
      );
    }

    // Verify late /api/templates backfill when preview opens before templates arrive
    await act(async () => root!.render(<Harness activeAgent={agentA} templates={[]} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    await act(async () => root!.render(<Harness activeAgent={agentA} templates={[baseTemplate]} />));
    const selects = host.querySelectorAll<HTMLSelectElement>(".crystallize-bar select");
    expect(selects[1]?.value).toBe("tpl_1");

    // Start confirm on agentA, switch to agentB before POST /api/tasks resolves
    const confirmBtn = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => { confirmBtn.click(); });
    await act(async () => root!.render(<Harness activeAgent={agentB} templates={[baseTemplate]} />));
    await act(async () => {
      resolveCreate(Response.json({ task: { id: "tsk_stale_a", title: "Stale A" } }, { status: 201 }));
      await Promise.resolve();
    });

    // Agent B must NOT receive Agent A's undo bar or stay locked
    expect(host.querySelector(".crystallize-undo-bar")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click());
    expect(host.querySelector(".crystallize-bar")).not.toBeNull();

    // Now complete Mode B on Agent B and verify remoteNotice.hadActiveAgent renders warning bar
    const confirmB = [...host.querySelectorAll<HTMLButtonElement>(".crystallize-foot-actions button")].at(-1)!;
    await act(async () => { confirmB.click(); });
    await act(async () => {
      resolveCreate(Response.json({ task: { id: "tsk_m2", title: "Task B" } }, { status: 201 }));
      await Promise.resolve();
    });
    const undoBtn = host.querySelector<HTMLButtonElement>(".crystallize-undo-actions button")!;
    await act(async () => undoBtn.click());
    expect(host.querySelector(".crystallize-undo-bar.crystallize-undo-conflict")).not.toBeNull();

    // Switching back to Agent A must NOT leak Agent B's warning bar
    await act(async () => root!.render(<Harness activeAgent={agentA} templates={[baseTemplate]} />));
    expect(host.querySelector(".crystallize-undo-bar")).toBeNull();
  });
});
