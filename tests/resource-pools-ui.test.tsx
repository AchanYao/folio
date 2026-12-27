// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { ResourceResumeDto, SchedulingSettingsDto, SlotWaitDto, StageResourceReadoutDto } from "@shared/resource-pools";
import { TASK_STATUSES } from "@shared/vocab";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Settings } from "../client/src/views/settings.js";
import { DecisionPanel } from "../client/src/views/detail/decision-panel.js";
import { buildDetailView } from "../client/src/views/detail/detail-view.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import { SlotWaitCard } from "../client/src/views/detail/slot-wait-card.js";
import { ResourceResumeIntervention } from "../client/src/views/detail/resource-resume-dialog.js";
import { StageResourceFields } from "../client/src/views/templates/stage-resource-fields.js";
import { translate } from "../client/src/lib/messages.js";

let view: Root | null = null;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const emptyCounts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];

const connections: ConnectionDto[] = [{
  id: "con_mac", name: "Mac Studio", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "local",
  hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
  connection: "connected", subscription: "healthy", freshness: "live", observedAt: null,
  retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
}];

const projects: ProjectDto[] = [
  {
    id: "prj_a", name: "Atlas", summary: "", defaultTemplateId: null, defaultConnectionId: "con_mac", defaultCwd: "/atlas",
    worktreeBase: null, worktreeEnabled: true, defaultModelCandidates: [], defaultPromptTemplate: "", isDefault: false, archivedAt: null, version: 0,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts: emptyCounts,
  },
  {
    id: "prj_b", name: "Field Notes", summary: "", defaultTemplateId: null, defaultConnectionId: "con_mac", defaultCwd: "/notes",
    worktreeBase: null, worktreeEnabled: true, defaultModelCandidates: [], defaultPromptTemplate: "", isDefault: false, archivedAt: "2026-02-01T00:00:00.000Z", version: 0,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts: emptyCounts,
  },
];

const templates: WorkflowTemplateDto[] = [{
  id: "tpl_1", name: "发布核验", description: "", catalogConnectionId: "con_mac", maxRejects: 3, rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: true, version: 0,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", stages: [],
}];

describe("Resource Pools UI components", () => {
  it("renders pool usage, per_project partition selector, over-budget banner, and preserves dialog draft on 409 conflict", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let settings: SchedulingSettingsDto = {
      schedulingPolicy: "continue_current",
      version: 2,
      updatedAt: "2026-12-20T00:00:00.000Z",
      resourcePools: [
        { id: "rpl_host", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 4, release: "run" },
        {
          id: "rpl_branch", name: "主分支写入", scope: "per_project", targetId: null, capacity: 1, release: "stage",
          partitionCapacities: [{ projectId: "prj_b", capacity: 2 }],
        },
      ],
      poolUsage: [
        { poolId: "rpl_host", partitionId: null, capacity: 4, used: 5, remaining: 0 },
        { poolId: "rpl_branch", partitionId: "prj_a", capacity: 1, used: 1, remaining: 0 },
        { poolId: "rpl_branch", partitionId: "prj_b", capacity: 2, used: 1, remaining: 1 },
      ],
    };
    let conflictOnce = true;
    const patches: unknown[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/settings/scheduling" && method === "GET") return Response.json(settings);
      if (url === "/api/settings/scheduling" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push(body);
        if (conflictOnce) {
          conflictOnce = false;
          settings = { ...settings, version: 3 };
          return Response.json({ error: { code: "conflict", message: "版本冲突" } }, { status: 409 });
        }
        settings = {
          ...settings,
          resourcePools: ((body.resourcePools as SchedulingSettingsDto["resourcePools"]) ?? settings.resourcePools).map((p, i) => ({
            ...p,
            id: p.id || `rpl_new_${i}`,
          })),
          version: settings.version + 1,
        };
        return Response.json(settings);
      }
      if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, version: 0, updatedAt: null });
      if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
      if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: false, rules: [], version: 0, updatedAt: null });
      if (url === "/api/settings/dispatch") return Response.json({ enabled: false, defaultConnectionId: null, defaultCwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
      if (url === "/api/task-types") return Response.json({ taskTypes: [] });
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(Settings, {
        humanName: "Owner",
        projects,
        connections,
        templates,
        onSaved: () => undefined,
        onExpired: () => undefined,
      })));
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Mac Studio");
      expect(host.textContent).toContain("主分支写入");
    });

    // Calm over-budget banner appears because Mac Studio used=5 > capacity=4.
    expect(host.textContent).toContain("部分资源池当前已用超过容量上限");
    expect(host.textContent).toContain("5 / 4");

    // Switching per_project partition dropdown from Atlas (1/1) to Field Notes (已归档) shows 1/2!
    const partSelect = host.querySelector<HTMLSelectElement>('select[aria-label*="主分支写入"]');
    expect(partSelect).not.toBeNull();
    expect(partSelect?.textContent).toContain("Field Notes（已归档）");
    await act(async () => {
      partSelect!.value = "prj_b";
      partSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("1 / 2");
    expect(host.textContent).toContain("单独设置");

    // Open Add Resource Pool dialog -> submit hits 409 conflict -> dialog stays OPEN with draft intact, retries with reloaded version 3!
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("添加资源池"));
    await act(async () => addBtn!.click());
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const nameInput = dialog().querySelector<HTMLInputElement>('input[name="poolName"]')!;
    const scopeSelect = dialog().querySelector<HTMLSelectElement>('select[name="poolScope"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(nameInput, "云端显卡");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      scopeSelect.value = "global";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await vi.waitFor(() => {
      expect(dialog().textContent).toContain("已刷新最新版本");
    });
    expect(dialog().querySelector<HTMLInputElement>('input[name="poolName"]')?.value).toBe("云端显卡");

    // Second submit uses reloaded version 3 and closes dialog!
    await act(async () => {
      dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect((patches[1] as { version?: number }).version).toBe(3);
  });

  it("renders SlotWaitCard breakdown (capacity shortfall + order yield + held locks) and ResourceResumeIntervention dialog", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const reconcileCalls: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/resource-resume/reconcile")) {
        reconcileCalls.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({ task: {} as TaskDto, outcome: "not_sent" });
      }
      return Response.json({});
    }));

    const slotWait: SlotWaitDto = {
      mode: "resume",
      held: [{ poolId: "rpl_dep", partitionId: null, name: "生产部署", scope: "global", targetName: null, release: "stage", capacity: 1, used: 1, remaining: 0, held: 1 }],
      missing: [
        { poolId: "rpl_host", partitionId: null, name: "Mac Studio", scope: "host", targetName: "Mac Studio", release: "run", capacity: 6, used: 5, remaining: 1, required: 2, cause: "capacity" },
        { poolId: "rpl_gpu", partitionId: null, name: "云端显卡", scope: "global", targetName: null, release: "run", capacity: 1, used: 0, remaining: 1, required: 1, cause: "order" },
      ],
    };
    const unknownResume: ResourceResumeDto = {
      kind: "brief_continue",
      messageId: "msg_1",
      phase: "unknown",
      updatedAt: "2026-12-20T01:00:00.000Z",
      unknownSince: "2026-12-20T01:00:00.000Z",
      hostName: "Mac Studio",
      canReconcile: true,
      blockReason: null,
    };
    const readout: StageResourceReadoutDto = {
      hostWeight: 2,
      hostName: "Mac Studio",
      hostPoolConfigured: true,
      items: [],
    };

    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement("div", null,
        createElement(SlotWaitCard, { slotWait, resourceResume: null, currentStageResources: readout }),
        createElement(ResourceResumeIntervention, { taskId: "tsk_1", expectedRunId: "run_1", resourceResume: unknownResume }),
      )));
    });

    expect(host.textContent).toContain("已持有");
    expect(host.textContent).toContain("生产部署");
    expect(host.textContent).toContain("恢复待补");
    expect(host.textContent).toContain("还差 1 点");
    expect(host.textContent).toContain("按序让位");

    const openBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("核查恢复指令"));
    await act(async () => openBtn!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const textarea = dialog.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "已核对 Paseo，未收到恢复指令");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await vi.waitFor(() => {
      expect(reconcileCalls).toHaveLength(1);
    });
    expect(reconcileCalls[0]).toMatchObject({
      expectedRunId: "run_1",
      messageId: "msg_1",
      expectedUpdatedAt: "2026-12-20T01:00:00.000Z",
      outcome: "not_sent",
      reason: "已核对 Paseo，未收到恢复指令",
    });
  });

  it("B-UI-1 + Important #7: preserves dialog draft across connections refresh, collapses archived projects in Disclosure, enforces two-step auto-pool confirmRemovalIds, displays merged alias usage, renders sending in primary blue, and moves radiogroup focus", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const aliasConnections: ConnectionDto[] = [
      ...connections,
      { ...connections[0]!, id: "con_mac_alias", name: "Mac Studio Tailscale" },
    ];
    let settings: SchedulingSettingsDto = {
      schedulingPolicy: "continue_current",
      version: 5,
      updatedAt: "2026-12-20T00:00:00.000Z",
      resourcePools: [
        { id: "rpl_host_main", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 6, release: "run" },
        { id: "rpl_host_alias", name: "Mac Alias", scope: "host", targetId: "con_mac_alias", capacity: 6, release: "run" },
        { id: "rpl_auto_prj", name: "Atlas Auto", scope: "project", targetId: "prj_a", capacity: 2, release: "run" },
        { id: "rpl_per_prj", name: "Branch Lock", scope: "per_project", targetId: null, capacity: 1, release: "stage" },
      ],
      poolUsage: [
        { poolId: "rpl_host_main", partitionId: null, capacity: 6, used: 4, remaining: 2 },
      ],
      mergedHostAliases: [
        { canonicalPoolId: "rpl_host_main", mergedPoolIds: ["rpl_host_main", "rpl_host_alias"], connectionIds: ["con_mac", "con_mac_alias"], effectiveCapacity: 6 },
      ],
    };
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/settings/scheduling" && method === "GET") return Response.json(settings);
      if (url === "/api/settings/scheduling" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push(body);
        const confirmIds = Array.isArray(body.confirmRemovalIds) ? body.confirmRemovalIds as string[] : [];
        const poolsAfter = (body.resourcePools as SchedulingSettingsDto["resourcePools"]) ?? settings.resourcePools;
        const deletingAuto = !poolsAfter.some((p) => p.id === "rpl_auto_prj");
        if (deletingAuto && !confirmIds.includes("rpl_auto_prj")) {
          return Response.json({
            error: {
              code: "resource_pool_in_use",
              message: "该自动匹配资源池当前命中 3 个未结束任务，删除须在 confirmRemovalIds 中显式确认其 ID。",
            },
          }, { status: 409 });
        }
        settings = { ...settings, resourcePools: poolsAfter, version: settings.version + 1 };
        return Response.json(settings);
      }
      if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, version: 0, updatedAt: null });
      if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
      if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: false, rules: [], version: 0, updatedAt: null });
      if (url === "/api/settings/dispatch") return Response.json({ enabled: false, defaultConnectionId: null, defaultCwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
      if (url === "/api/task-types") return Response.json({ taskTypes: [] });
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    const renderSettings = (conns: ConnectionDto[]) => createElement(LanguageProvider, null, createElement(Settings, {
      humanName: "Owner",
      projects,
      connections: conns,
      templates,
      onSaved: () => undefined,
      onExpired: () => undefined,
    }));
    await act(async () => { view?.render(renderSettings(aliasConnections)); });
    await vi.waitFor(() => { expect(host.textContent).toContain("Mac Alias"); });

    // Important #7: Non-canonical host alias row displays canonical merged usage (4 / 6) and merged tag, NOT 0 / 6!
    const aliasRow = [...host.querySelectorAll<HTMLLIElement>("li.rp-row")].find((li) => li.textContent?.includes("Mac Alias"))!;
    expect(aliasRow.textContent).toContain("4 / 6");
    expect(aliasRow.textContent).toContain("同机合并计点");

    // B-UI-1: Edit Branch Lock (per_project) -> archived projects are collapsed inside <Disclosure> (defaultOpen=false).
    const perPrjRow = [...host.querySelectorAll<HTMLLIElement>("li.rp-row")].find((li) => li.textContent?.includes("Branch Lock"))!;
    await act(async () => { perPrjRow.querySelector<HTMLButtonElement>("button")!.click(); });
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const nameInput = dialog().querySelector<HTMLInputElement>('input[name="poolName"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(nameInput, "Unsaved Draft Name");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Simulate SSE/tab refresh passing a brand-new `connections` array reference -> draft MUST stay intact!
    await act(async () => { view?.render(renderSettings(aliasConnections.map((c) => ({ ...c })))); });
    expect(dialog().querySelector<HTMLInputElement>('input[name="poolName"]')?.value).toBe("Unsaved Draft Name");

    // Archived projects Disclosure in per_project partitions is collapsed by default.
    const partitionsDisclosure = dialog().querySelector<HTMLDetailsElement>("details.rp-partitions-disclosure")!;
    await act(async () => {
      partitionsDisclosure.querySelector<HTMLElement>("summary")!.click();
    });
    const archivedDisclosure = dialog().querySelector<HTMLDetailsElement>("details.rp-archived-disclosure")!;
    expect(archivedDisclosure).not.toBeNull();
    expect(archivedDisclosure.open).toBe(false);
    expect(archivedDisclosure.textContent).toContain("Field Notes（已归档）");

    // Close dialog, then edit Atlas Auto (scope=project) and test two-step auto-pool delete confirmRemovalIds!
    await act(async () => {
      [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("取消"))!.click();
    });
    const autoRow = [...host.querySelectorAll<HTMLLIElement>("li.rp-row")].find((li) => li.textContent?.includes("Atlas Auto"))!;
    await act(async () => { autoRow.querySelector<HTMLButtonElement>("button")!.click(); });
    await act(async () => {
      [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("删除池"))!.click();
    });
    // First confirm click MUST send PATCH WITHOUT confirmRemovalIds -> server returns 409 count=3 -> secondary prompt appears!
    await act(async () => {
      [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("确认删除"))!.click();
    });
    await vi.waitFor(() => {
      expect(dialog().textContent).toContain("当前匹配 3 个未完成任务");
    });
    expect(patches[0]?.confirmRemovalIds).toBeUndefined();
    // Second confirm click sends confirmRemovalIds: ["rpl_auto_prj"] and closes dialog!
    await act(async () => {
      [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("确认删除"))!.click();
    });
    await vi.waitFor(() => { expect(document.querySelector('[role="dialog"]')).toBeNull(); });
    expect(patches[1]?.confirmRemovalIds).toEqual(["rpl_auto_prj"]);

    // B-UI-1: DecisionPanel maps resourceResume.phase === "sending" to data-kind="starting" (primary blue, NOT amber).
    const detailData: DetailPayload = {
      task: {
        id: "tsk_send", projectId: "prj_a", projectName: "Atlas", title: "Sending Task", description: "", status: "in_progress",
        priority: "medium", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
        reviewerName: "Owner", nextAction: "", acceptanceCriteria: "", templateId: null, workflowState: "awaiting_delivery",
        currentStageId: "stg_1", currentRunId: "run_1", maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0,
        autoRejectSourceStageId: null, archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
        reuseStageAgent: true, worktreeEnabled: null, worktreeBase: null, completedAt: null, closeReason: null, closedAt: null,
        closedBy: null, externalRef: null, externalUrl: "", externalSourceId: null,
        createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
      },
      stages: [{
        id: "stg_1", taskId: "tsk_send", sourceStageId: null, position: 0, name: "Impl", kind: "agent", promptTemplate: "",
        roleId: null, roleName: null, connectionId: "con_mac", cwd: null, provider: null, modeId: null, thinkingOptionId: null,
        modelCandidates: [], isolateWorkspace: false, delaySeconds: null, waitUntil: null, waitUntilTime: null, waitTimezone: null,
        timeoutSeconds: null, timeoutEscalation: null, autoAdvance: true, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
        allowAgentEditFutureStages: false, allowAgentSubmitSetupProposal: false, allowAgentDispatch: false, hostWeight: 1, resourceClaims: [],
        status: "active", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
      }],
      archivedStages: [],
      runs: [{
        id: "run_1", taskId: "tsk_send", taskStageId: "stg_1", attempt: 1, kind: "agent", status: "awaiting_delivery",
        connectionId: "con_mac", paseoAgentId: "agt_1", paseoAgentTitle: null, paseoWorkspaceId: null, cwd: "/atlas", wakeAt: null,
        provider: "omp/viate/grok-4.7", candidateIndex: 0, lastMessage: null, error: null, deliverySummary: null, deliveredBy: null,
        spawnNonce: null, usage: null, unreconciled: false, autoRejectParked: false, externalSession: false,
        paseoUnreachableAt: null, paseoUnreachableReason: null, timeoutEffectiveSeconds: null, timeoutSource: null, activeRunningSince: null,
        timeoutEscalatedAt: null, timeoutEscalationCount: 0, timeoutSnoozedUntil: null, startedAt: "2026-12-20T00:00:00.000Z",
        finishedAt: null, updatedAt: "2026-12-20T00:00:00.000Z", fallbackHistory: [],
      }],
      comments: [],
      attachments: [],
      artifacts: [],
      activity: [],
      associations: [],
      dispatches: [],
      links: [],
      acceptanceChecklist: [],
      acceptanceChecklistRevision: 0,
      acceptanceAction: null,
      currentWorkspace: null,
      latestHistoricalAgent: null,
      stageStopReason: null,
      paseoPermissionPending: false,
      activeBrief: null,
      setupProposal: null,
      stageWait: null,
      costSummary: null,
      parents: [],
      childProgress: null,
      slotWait: null,
      resourceResume: {
        kind: "brief_continue",
        messageId: "msg_sending",
        phase: "sending",
        updatedAt: "2026-12-20T00:01:00.000Z",
        unknownSince: null,
        hostName: "Mac Studio",
        canReconcile: false,
        blockReason: null,
      },
      stageResources: {},
    };
    const detailView = buildDetailView({
      data: detailData, projects, connections, workspaceHold: false, language: "zh-CN",
      t: ((key: Parameters<typeof translate>[1], ...args: Array<string | number>) => translate("zh-CN", key, ...args)) as never,
    });
    const host2 = document.createElement("div");
    document.body.append(host2);
    const root2 = createRoot(host2);
    await act(async () => {
      root2.render(createElement(LanguageProvider, null, createElement(DecisionPanel, {
        data: detailData, view: detailView, posting: false, workflowPending: false, closePending: false, decisionsLocked: false,
        inboxDock: false, dockRef: { current: null }, closeRef: { current: null }, outageDescription: "o", diagnosticLabel: "d",
        summary: "", setSummary: () => undefined, rejectDraft: null, setRejectDraft: () => undefined, targetStageId: "",
        setTargetStageId: () => undefined, handoffStageId: null, error: null, templates, onAct: async () => undefined,
        openRejectDraft: () => undefined, onOpenTask: () => undefined, onCloseDraft: () => undefined,
      })));
    });
    expect(host2.querySelector("h3.chip")?.getAttribute("data-kind")).toBe("starting");
    await act(async () => root2.unmount());

    // Important #7: StageResourceFields arrow key moves keyboard focus to selected radio button!
    let currentWeight: 0 | 1 | 2 | 3 = 1;
    const host3 = document.createElement("div");
    document.body.append(host3);
    const root3 = createRoot(host3);
    const renderStageFields = () => createElement(LanguageProvider, null, createElement(StageResourceFields, {
      stage: {
        key: "k1", sourceStageId: null, name: "Impl", kind: "agent", promptTemplate: "", roleId: "", roleName: "", connectionId: "con_mac", cwd: "",
        candidates: [], isolateWorkspace: false, delayMode: "relative", delayAmount: "", delayUnit: "minutes", waitUntil: "", waitUntilOriginal: "",
        waitUntilEdited: false, waitUntilTime: "", waitTimezone: "", timeoutAmount: "", timeoutUnit: "minutes", timeoutEscalation: "inbox",
        autoAdvance: true, defaultRejectKey: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
        allowAgentEditFutureStages: false, allowAgentSubmitSetupProposal: false, allowAgentDispatch: false,
        hostWeight: currentWeight, resourceClaims: [],
      },
      connections, resourcePools: [], previewProject: projects[0]!, templateId: "tpl_1",
      onChange: (patch) => { if (patch.hostWeight !== undefined) currentWeight = patch.hostWeight; },
    }));
    await act(async () => { root3.render(renderStageFields()); });
    const group = host3.querySelector<HTMLElement>('[role="radiogroup"]')!;
    const radios = [...host3.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    radios[1]!.focus();
    await act(async () => {
      group.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(currentWeight).toBe(2);
    expect(document.activeElement).toBe(radios[2]);
    await act(async () => root3.unmount());

    // Important #7: ResourceResumeIntervention calls onReconciled on 409 conflict & disables submit if canReconcile becomes false.
    let reconciledCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "resource_resume_conflict", message: "冲突" } }, { status: 409 })));
    const host4 = document.createElement("div");
    document.body.append(host4);
    const root4 = createRoot(host4);
    const baseResume: ResourceResumeDto = {
      kind: "brief_continue", messageId: "m1", phase: "unknown", updatedAt: "2026-12-20T00:00:00.000Z",
      unknownSince: "2026-12-20T00:00:00.000Z", hostName: "Mac", canReconcile: true, blockReason: null,
    };
    await act(async () => {
      root4.render(createElement(LanguageProvider, null, createElement(ResourceResumeIntervention, {
        taskId: "tsk_1", expectedRunId: "run_1", resourceResume: baseResume,
        onReconciled: async () => { reconciledCalls += 1; },
      })));
    });
    await act(async () => { host4.querySelector<HTMLButtonElement>("button")!.click(); });
    const dlg4 = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const ta4 = dlg4.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(ta4, "核实说明");
      ta4.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { dlg4.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    await vi.waitFor(() => { expect(reconciledCalls).toBe(1); });
    await act(async () => {
      root4.render(createElement(LanguageProvider, null, createElement(ResourceResumeIntervention, {
        taskId: "tsk_1", expectedRunId: "run_1", resourceResume: { ...baseResume, canReconcile: false, blockReason: "running" },
        onReconciled: async () => { reconciledCalls += 1; },
      })));
    });
    expect(dlg4.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    expect(dlg4.textContent).toContain("原会话仍在运行中");
    await act(async () => root4.unmount());
  });
});
