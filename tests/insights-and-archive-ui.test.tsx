// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InsightsResponseDto } from "../shared/dto/insights.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { Overview } from "../client/src/views/overview.js";
import { Insights } from "../client/src/views/insights.js";
import { CreateDialog } from "../client/src/features/create/create-dialog.js";
import { BoardToolbar } from "../client/src/features/board/board-toolbar.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";
import { Settings } from "../client/src/views/settings.js";
import { projectForDirectory } from "../client/src/features/board/free-sessions.js";
import { AppShell } from "../client/src/features/shell/app-shell.js";

const zeroCounts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];

function makeProject(overrides: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    isDefault: false,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    worktreeBase: null,
    worktreeEnabled: true,
    version: 2,
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    counts: { ...zeroCounts },
    ...overrides,
  };
}

function makeInsights(overrides: Partial<InsightsResponseDto> = {}): InsightsResponseDto {
  return {
    window: { days: 30, from: "2026-11-23T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" },
    scope: { projectId: null, projectName: null, includeArchived: false, projectCount: 2, activeProjectCount: 2, archivedProjectCount: 0 },
    throughput: { createdCount: 12, completedCount: 10, closedCount: 2, terminalCount: 12, closeRate: 2 / 12, currentActiveCount: 3 },
    cycle: {
      wallClockMs: { medianMs: 14.2 * 3_600_000, p90Ms: 38.6 * 3_600_000, sampleSize: 10 },
      activeRunMs: { medianMs: 1.8 * 3_600_000, p90Ms: 4.5 * 3_600_000, sampleSize: 9 },
      flowEfficiency: { median: 0.127, p25: 0.08, sampleSize: 9 },
    },
    quality: {
      workflowCompletedCount: 10,
      firstPassCount: 8,
      firstPassRate: 0.8,
      avgRejectsPerCompletedTask: 0.4,
      windowRejectCount: 4,
      windowRejectedTaskCount: 3,
      rejectionsByStage: [
        { stageName: "并行审查", rejectCount: 3, share: 0.75, affectedTaskCount: 2, avgPosition: 2 },
        { stageName: "(unnamed)", rejectCount: 1, share: 0.25, affectedTaskCount: 1, avgPosition: 0 },
      ],
    },
    telemetry: {
      totalAgentRuns: 20,
      tokenReportedRuns: 18,
      costReportedRuns: 15,
      contextReportedRuns: 16,
      tokenCoverageRate: 0.9,
      costCoverageRate: 0.75,
      contextCoverageRate: 0.8,
      inputTokens: 1_200_000,
      cachedInputTokens: 500_000,
      outputTokens: 300_000,
      totalCostUsd: 12.5,
      contextRatioMedian: 0.54,
      contextRatioMax: 0.91,
    },
    modelSwitches: {
      totalEvents: 5,
      switchedCount: 4,
      skippedCount: 0,
      failedCount: 1,
      runsWithFallbackCount: 6,
      retentionLimit: 500,
      truncated: true,
      byReason: [{ reasonCode: "rate_limit", count: 5, switchedCount: 4, skippedCount: 0, failedCount: 1 }],
      byProvider: [{ fromProvider: "viate/grok-4.7", count: 5, switchedCount: 4, failedCount: 1 }],
    },
    projects: [
      {
        projectId: "prj_active",
        projectName: "Folio",
        isDefault: false,
        archivedAt: null,
        currentActiveCount: 3,
        createdCount: 12,
        completedCount: 10,
        closedCount: 2,
        closeRate: 2 / 12,
        medianWallClockMs: 14.2 * 3_600_000,
        medianActiveRunMs: 1.8 * 3_600_000,
        medianFlowEfficiency: 0.127,
        workflowCompletedCount: 10,
        firstPassRate: 0.8,
        windowRejectCount: 4,
        totalAgentRuns: 20,
        totalCostUsd: 12.5,
        costCoverageRate: 0.75,
        modelSwitchCount: 5,
      },
    ],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Overview archive fold, dropdown filtering, and Insights UI", () => {
  it("folds archived projects in Overview, replaces inline delete with instant archive + toast undo, and keeps per-project and archived counts", async () => {
    const active = makeProject({ id: "prj_a", name: "Folio", version: 3, counts: { ...zeroCounts, in_progress: 2 } });
    const def = makeProject({ id: "prj_default", name: "默认项目", isDefault: true, version: 0 });
    const archived = makeProject({
      id: "prj_old",
      name: "实验验证 · A",
      version: 4,
      archivedAt: "2026-12-21T00:00:00.000Z",
      counts: { ...zeroCounts, in_progress: 1, done: 3 },
    });

    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method, body });
      if (url.endsWith(`/api/projects/${active.id}`) && body.archived === true) {
        return new Response(JSON.stringify({ project: { ...active, version: 4, archivedAt: "2026-12-23T03:00:00.000Z" } }), { status: 200 });
      }
      if (url.endsWith(`/api/projects/${active.id}`) && body.archived === false) {
        return new Response(JSON.stringify({ project: { ...active, version: 5, archivedAt: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const onChanged = vi.fn();
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Overview
            projects={[active, def, archived]}
            templates={[]}
            inbox={[]}
            connections={[]}
            onOpenTask={() => {}}
            onOpenProject={() => {}}
            onOpenStatus={() => {}}
            onOpenAgents={() => {}}
            onOpenScheduling={() => {}}
            onNewProject={() => {}}
            onChanged={onChanged}
          />
          <Feedback />
        </LanguageProvider>,
      );
    });

    // Active table has only Folio + 默认项目; archived project is NOT in active table
    const tableRows = [...container.querySelectorAll(".project-table tbody tr")];
    expect(tableRows).toHaveLength(2);
    expect(tableRows[0]?.textContent).toContain("Folio");
    expect(tableRows[0]?.querySelectorAll("td")[2]?.textContent).toContain("2");
    expect(tableRows[0]?.textContent).toContain("归档");
    expect(tableRows[0]?.textContent).not.toContain("删除");
    // Default row has only 编辑
    expect(tableRows[1]?.querySelectorAll(".row-actions button")).toHaveLength(1);

    // Archived projects live in default-collapsed Disclosure
    const disclosure = container.querySelector<HTMLDetailsElement>(".archived-projects-disclosure");
    expect(disclosure).toBeTruthy();
    expect(disclosure?.open).toBe(false);
    expect(disclosure?.textContent).toContain("已归档项目（1）");
    expect(disclosure?.textContent).toContain("4 个任务");

    // Click instant Archive -> PATCH with version: 3, archived: true -> Toast with Undo -> click Undo -> PATCH version: 4, archived: false
    const archiveBtn = [...tableRows[0]!.querySelectorAll("button")].find((b) => b.textContent === "归档")!;
    await act(async () => { archiveBtn.click(); });
    await flush();
    expect(calls[0]).toEqual({ url: `/api/projects/${active.id}`, method: "PATCH", body: { version: 3, archived: true } });

    const undoBtn = container.querySelector<HTMLButtonElement>(".feedback-action");
    expect(undoBtn?.textContent).toBe("撤销");
    await act(async () => { undoBtn!.click(); });
    await flush();
    expect(calls[1]).toEqual({ url: `/api/projects/${active.id}`, method: "PATCH", body: { version: 4, archived: false } });
  });

  it("filters archived projects across dropdowns, preserves selected archived values, and skips archived dirs for free sessions", async () => {
    const active = makeProject({ id: "prj_active", name: "Folio", defaultConnectionId: "con_1", defaultCwd: "/repo" });
    const archived = makeProject({
      id: "prj_arch",
      name: "Old Exp",
      defaultConnectionId: "con_1",
      defaultCwd: "/repo/old",
      archivedAt: "2026-12-10T00:00:00.000Z",
    });

    // Free session directory matcher skips archived project
    expect(projectForDirectory([active, archived], "con_1", "/repo/old")?.id).toBe("prj_active");

    // CreateDialog excludes archived & falls back from archived defaultProjectId
    await act(async () => {
      root.render(
        <LanguageProvider>
          <CreateDialog
            kind="task"
            projects={[active, archived]}
            defaultProjectId={archived.id}
            templates={[]}
            templateResource={{ loaded: true, error: null, retry: () => {} }}
            connections={[]}
            onClose={() => {}}
            onRefresh={() => {}}
            onCreated={() => {}}
          />
        </LanguageProvider>,
      );
    });
    const createSelect = document.querySelector<HTMLSelectElement>('select[aria-label="项目"]');
    expect(createSelect).toBeTruthy();
    expect([...createSelect!.options].map((o) => o.value)).toEqual([active.id]);
    expect(createSelect!.value).toBe(active.id);

    // BoardToolbar retains selected archived project with suffix
    await act(async () => {
      root.render(
        <LanguageProvider>
          <BoardToolbar
            projects={[active, archived]}
            taskTypes={[]}
            projectId={archived.id}
            status=""
            taskTypeId=""
            priority=""
            onlyWaiting={false}
            inboxCount={0}
            sort="updated"
            onProject={() => {}}
            onStatus={() => {}}
            onTaskType={() => {}}
            onPriority={() => {}}
            onOnlyWaiting={() => {}}
            onOpenInbox={() => {}}
            onSort={() => {}}
          />
        </LanguageProvider>,
      );
    });
    const boardSelect = container.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!;
    const archivedOpt = [...boardSelect.options].find((o) => o.value === archived.id);
    expect(archivedOpt?.textContent).toContain("（已归档）");

    // PropertiesPanel preserves task's archived project with suffix
    const task = {
      id: "tsk_1",
      projectId: archived.id,
      projectName: archived.name,
      title: "Archived Task",
      description: "",
      status: "in_progress",
      priority: "none",
      taskTypeId: null,
      taskType: null,
      ownerType: "human",
      ownerName: "Owner",
      ownerAgentKey: null,
      reviewerName: "Owner",
      nextAction: "",
      acceptanceCriteria: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      templateId: null,
      archiveAgentOnStageDeliver: false,
      archiveWorkspaceOnWorkflowComplete: false,
      reuseStageAgent: false,
      currentStageId: null,
      currentRunId: null,
      workflowState: "idle",
      completedAt: null,
      closedAt: null,
      closedBy: null,
      closeReason: null,
      externalRef: null,
      externalUrl: "",
      externalSourceId: null,
      maxRejects: 3,
      rejectLimitPrompt: "",
      autoRejectCount: 0,
      autoRejectSourceStageId: null,
      worktreeEnabled: null,
      worktreeBase: null,
    } as TaskDto;

    await act(async () => {
      root.render(
        <LanguageProvider>
          <PropertiesPanel
            task={task}
            stages={[]}
            projects={[active, archived]}
            connections={[]}
            associations={[]}
            dispatches={[]}
            idempotencyKey="k1"
            onChanged={() => {}}
          />
        </LanguageProvider>,
      );
    });
    const editBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "编辑属性")!;
    await act(async () => { editBtn.click(); });
    const propSelect = container.querySelector<HTMLSelectElement>('select[name="projectId"]')!;
    expect(propSelect.value).toBe(archived.id);
    expect([...propSelect.options].find((o) => o.value === archived.id)?.textContent).toContain("（已归档）");

    // Settings uses unified resource pools and tags archived projects in per-project partition selectors
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      schedulingPolicy: "continue_current",
      version: 1,
      updatedAt: null,
      resourcePools: [{
        id: "pool_per_project",
        name: "项目测试库",
        scope: "per_project",
        targetId: null,
        capacity: 1,
        release: "run",
        partitionCapacities: [{ projectId: archived.id, capacity: 2 }],
      }],
      poolUsage: [],
      mergedHostAliases: [],
    }), { status: 200 }));
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Settings
            humanName="Owner"
            projects={[active, archived]}
            onSaved={() => {}}
            onProjectsChanged={() => {}}
            onExpired={() => {}}
          />
        </LanguageProvider>,
      );
    });
    await flush();
    expect(container.querySelector(".settings-archived-limits")).toBeNull();
    const partitionSelect = container.querySelector<HTMLSelectElement>(".rp-partition-picker select");
    expect(partitionSelect).toBeTruthy();
    expect([...(partitionSelect?.options ?? [])].map((option) => option.value)).toEqual([active.id, archived.id]);
    expect([...(partitionSelect?.options ?? [])].find((option) => option.value === archived.id)?.textContent).toContain("（已归档）");
  });

  it("places Insights first in the Manage rail group and renders metrics, truncation notice, drill-down, and empty state", async () => {
    // Verify nav placement in AppShell: Insights sits in Manage's system group and the horizon stays compact.
    await act(async () => {
      root.render(
        <LanguageProvider>
          <AppShell
            demo={false}
            view="insights"
            inboxCount={0}
            connections={[]}
            onGo={() => {}}
            onOpenShare={() => {}}
            onShowTasks={() => {}}
            onOpenPending={() => {}}
            authRequired={false}
            onExpired={() => {}}
            onOpenSearch={() => {}}
            platform="other"
            search={null}
            contentRef={{ current: null }}
            extra={null}
          >
            <div>body</div>
          </AppShell>
        </LanguageProvider>,
      );
    });
    const manageTrigger = container.querySelector<HTMLButtonElement>(".hz-manage")!;
    expect(manageTrigger.getAttribute("aria-current")).toBe("page");
    await act(async () => manageTrigger.click());
    const groups = [...container.querySelectorAll<HTMLElement>(".hz-popover .manage-group")];
    const systemGroup = groups.find((group) => group.querySelector(".pop-section-label")?.textContent === "系统与工具")!;
    expect(systemGroup.querySelector(".manage-item")?.getAttribute("aria-label")).toBe("质量度量");
    expect(systemGroup.querySelector('.manage-item[aria-label="质量度量"]')?.getAttribute("aria-current")).toBe("page");
    await act(async () => manageTrigger.click());

    // Insights page fetch + drill-down + empty state
    const active = makeProject({ id: "prj_active", name: "Folio" });
    const archived = makeProject({ id: "prj_arch", name: "实验验证 · A", archivedAt: "2026-12-20T00:00:00.000Z" });
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("days=7")) {
        return new Response(JSON.stringify(makeInsights({
          window: { days: 7, from: "2026-12-16T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" },
          throughput: { createdCount: 0, completedCount: 0, closedCount: 0, terminalCount: 0, closeRate: null, currentActiveCount: 2 },
          cycle: {
            wallClockMs: { medianMs: null, p90Ms: null, sampleSize: 0 },
            activeRunMs: { medianMs: null, p90Ms: null, sampleSize: 0 },
            flowEfficiency: { median: null, p25: null, sampleSize: 0 },
          },
          quality: {
            workflowCompletedCount: 0,
            firstPassCount: 0,
            firstPassRate: null,
            avgRejectsPerCompletedTask: null,
            windowRejectCount: 0,
            windowRejectedTaskCount: 0,
            rejectionsByStage: [],
          },
          telemetry: {
            totalAgentRuns: 0,
            tokenReportedRuns: 0,
            costReportedRuns: 0,
            contextReportedRuns: 0,
            tokenCoverageRate: null,
            costCoverageRate: null,
            contextCoverageRate: null,
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: null,
            totalCostUsd: null,
            contextRatioMedian: null,
            contextRatioMax: null,
          },
          modelSwitches: {
            totalEvents: 0,
            switchedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            runsWithFallbackCount: 0,
            retentionLimit: 500,
            truncated: false,
            byReason: [],
            byProvider: [],
          },
          projects: [],
        })), { status: 200 });
      }
      return new Response(JSON.stringify(makeInsights()), { status: 200 });
    });

    const onOpenProject = vi.fn();
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Insights projects={[active, archived]} revision={0} onOpenProject={onOpenProject} onExpired={() => {}} />
        </LanguageProvider>,
      );
    });
    await flush();

    expect(requestedUrls[0]).toBe("/api/insights?days=30");
    expect(container.textContent).toContain("80.0%");
    expect(container.textContent).toContain("部分覆盖 · 仅含 15 / 20 次运行");
    expect(container.textContent).toContain("事件记录已触及 500 条全局保留上限");
    expect(container.textContent).toContain("并行审查");
    expect(container.textContent).toContain("（未命名阶段）");

    // Drill down into project by clicking its name in the comparison table
    const drillBtn = container.querySelector<HTMLButtonElement>(".insights-cell-project button")!;
    await act(async () => { drillBtn.click(); });
    await flush();
    expect(requestedUrls.at(-1)).toBe("/api/insights?days=30&projectId=prj_active");
    expect(container.querySelector(".insights-drill-bar")?.textContent).toContain("返回项目列表");
    expect(container.querySelector(".insights-table")).toBeNull();

    // Switch window to 7 days -> renders honest empty state with quick switch back to 30 days
    const windowSelect = container.querySelector<HTMLSelectElement>('select[aria-label="时间窗口"]')!;
    await act(async () => {
      windowSelect.value = "7";
      windowSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain("近 7 天暂无已完成或阶段运行记录");
    expect(container.textContent).toContain("切换至近 30 天");
    expect(container.textContent).toContain("—");
  });

  it("refreshes live ProjectDto version inside ProjectEditor after 409 conflict while preserving unsaved draft ([B1])", async () => {
    const initial = makeProject({ id: "prj_edit", name: "Folio", summary: "Old summary", version: 2 });
    const refreshed = { ...initial, version: 3 };
    const patchCalls: Array<Record<string, unknown>> = [];
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/settings/scheduling")) {
        return new Response(JSON.stringify({ schedulingPolicy: "continue_current" }), { status: 200 });
      }
      if (url.endsWith(`/api/projects/${initial.id}`) && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchCalls.push(body);
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: { code: "conflict", key: "project.version_conflict", message: "stale" } }), { status: 409 });
        }
        return new Response(JSON.stringify({ project: { ...refreshed, name: String(body.name), summary: String(body.summary), version: 4 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    let currentProjects = [initial];
    const renderOverview = async () => {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <Overview
              projects={currentProjects}
              templates={[]}
              inbox={[]}
              connections={[]}
              onOpenTask={() => {}}
              onOpenProject={() => {}}
              onOpenStatus={() => {}}
              onOpenAgents={() => {}}
              onOpenScheduling={() => {}}
              onNewProject={() => {}}
              onChanged={() => {
                currentProjects = [refreshed];
                void renderOverview();
              }}
            />
            <Feedback />
          </LanguageProvider>,
        );
      });
    };

    await renderOverview();
    const editBtn = [...container.querySelectorAll<HTMLButtonElement>(".project-table button")].find((b) => b.textContent === "编辑")!;
    await act(async () => { editBtn.click(); });
    await flush();

    // Edit summary draft in the open ProjectEditor dialog
    const summaryInput = document.querySelector<HTMLInputElement>('input[name="summary"]')!;
    expect(summaryInput.value).toBe("Old summary");
    await act(async () => {
      summaryInput.value = "Unsaved user draft";
      summaryInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // First submit sends version: 2 -> 409 -> parent refreshes projects to version: 3; draft stays intact
    const form = document.querySelector<HTMLFormElement>("form.form-grid")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(patchCalls[0]?.version).toBe(2);
    expect(document.querySelector<HTMLInputElement>('input[name="summary"]')?.value).toBe("Unsaved user draft");
    expect(document.querySelector('[role="alert"]')).toBeTruthy();

    // Second submit uses refreshed version: 3 and preserves the unsaved draft
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(patchCalls[1]?.version).toBe(3);
    expect(patchCalls[1]?.summary).toBe("Unsaved user draft");
    expect(document.querySelector("form.form-grid")).toBeNull();
  });

  it("never mixes stale scope A metrics under a failed scope B switch, handles days=30/90 empty states, and formats English singular/plural ([B2][B3])", async () => {
    const projA = makeProject({ id: "prj_a", name: "Alpha" });
    const projB = makeProject({ id: "prj_b", name: "Beta" });

    const emptyPayload = (days: 7 | 30 | 90, projectId: string | null = null): InsightsResponseDto => makeInsights({
      window: { days, from: "2026-10-01T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" },
      scope: { projectId, projectName: projectId ? "Alpha" : null, includeArchived: false, projectCount: 1, activeProjectCount: 1, archivedProjectCount: 0 },
      throughput: { createdCount: 0, completedCount: 0, closedCount: 0, terminalCount: 0, closeRate: null, currentActiveCount: 1 },
      cycle: {
        wallClockMs: { medianMs: null, p90Ms: null, sampleSize: 0 },
        activeRunMs: { medianMs: null, p90Ms: null, sampleSize: 0 },
        flowEfficiency: { median: null, p25: null, sampleSize: 0 },
      },
      quality: {
        workflowCompletedCount: 0,
        firstPassCount: 0,
        firstPassRate: null,
        avgRejectsPerCompletedTask: null,
        windowRejectCount: 0,
        windowRejectedTaskCount: 0,
        rejectionsByStage: [],
      },
      telemetry: {
        totalAgentRuns: 0,
        tokenReportedRuns: 0,
        costReportedRuns: 0,
        contextReportedRuns: 0,
        tokenCoverageRate: null,
        costCoverageRate: null,
        contextCoverageRate: null,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        totalCostUsd: null,
        contextRatioMedian: null,
        contextRatioMax: null,
      },
      modelSwitches: {
        totalEvents: 0,
        switchedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        runsWithFallbackCount: 0,
        retentionLimit: 500,
        truncated: false,
        byReason: [],
        byProvider: [],
      },
      projects: [],
    });

    let failProjectB = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("days=90")) {
        return new Response(JSON.stringify(emptyPayload(90, "prj_b")), { status: 200 });
      }
      if (url.includes("projectId=prj_b")) {
        if (failProjectB) {
          return new Response(JSON.stringify({ error: { code: "internal", message: "boom" } }), { status: 500 });
        }
        return new Response(JSON.stringify(emptyPayload(30, "prj_b")), { status: 200 });
      }
      return new Response(JSON.stringify(makeInsights({
        quality: {
          workflowCompletedCount: 10,
          firstPassCount: 8,
          firstPassRate: 0.8,
          avgRejectsPerCompletedTask: 0.2,
          windowRejectCount: 2,
          windowRejectedTaskCount: 1,
          rejectionsByStage: [{ stageName: "Review", rejectCount: 2, share: 1, affectedTaskCount: 1, avgPosition: 1 }],
        },
      })), { status: 200 });
    });

    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Insights projects={[projA, projB]} revision={0} onOpenProject={() => {}} onExpired={() => {}} />
        </LanguageProvider>,
      );
    });
    await flush();

    // English singular/plural: "2 rejects in window · 1 task" & "2 rejects · 1 task"
    expect(container.textContent).toContain("2 rejects in window · 1 task");
    expect(container.textContent).toContain("2 rejects · 1 task");
    expect(container.textContent).toContain("80.0%");

    // Switch to project B whose fetch fails -> must show error banner + Retry AND NOT leak scope A's 80.0% metrics
    const scopeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Project scope"]')!;
    await act(async () => {
      scopeSelect.value = "project:prj_b";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(container.querySelector(".note.bad")?.textContent).toContain("Retry");
    expect(container.textContent).not.toContain("80.0%");
    expect(container.querySelector(".insights-kpi-row")).toBeNull();

    // Retry succeeds -> days=30 empty state offers ONLY "Switch to 90 days" and hint mentions 90 days (not 30 or 90)
    failProjectB = false;
    const retryBtn = container.querySelector<HTMLButtonElement>(".note.bad button.linkish")!;
    await act(async () => { retryBtn.click(); });
    await flush();
    expect(container.textContent).toContain("Expand the window to 90 days");
    expect(container.textContent).not.toContain("30 or 90 days");
    const switchNinetyBtn = [...container.querySelectorAll<HTMLButtonElement>(".insights-empty button")].find((b) => b.textContent === "Switch to 90 days")!;
    expect(switchNinetyBtn).toBeTruthy();

    // Switch to 90 days -> empty state must NOT offer "Switch to 30 days" (no shrinking) and must not say "Expand"
    await act(async () => { switchNinetyBtn.click(); });
    await flush();
    expect(container.textContent).toContain("No completed tasks or stage runs in the last 90 days");
    expect(container.textContent).not.toContain("Switch to 30 days");
    expect(container.textContent).not.toContain("Expand the window");
    expect(container.querySelector(".insights-empty")?.textContent).toContain("Back to portfolio");
  });

  it("enforces 44px coarse/narrow touch targets for Insights retry and empty-state buttons ([B4])", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const css = fs.readFileSync(path.resolve("client/src/styles/settings.css"), "utf8");
    const blocks = [...css.matchAll(/@media \(max-width: 960px\), \(any-pointer: coarse\) \{[\s\S]*?\n\}/g)].map((m) => m[0]);
    const insightsBlock = blocks.find((b) => b.includes(".insights-page .note.bad button.linkish"));
    expect(insightsBlock).toBeTruthy();
    expect(insightsBlock).toContain(".insights-empty .detail-actions button");
    expect(insightsBlock).toContain("min-height: 44px");
  });
});
