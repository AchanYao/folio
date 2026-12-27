// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { ResourcePoolDto, ResourceResumeDto, SchedulingSettingsDto, StageResourceReadoutDto } from "@shared/resource-pools";
import { TASK_STATUSES } from "@shared/vocab";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Settings } from "../client/src/views/settings.js";
import { ResourcePoolDialog } from "../client/src/features/settings/resource-pool-dialog.js";
import { SlotWaitCard } from "../client/src/views/detail/slot-wait-card.js";
import { StageResourceFields } from "../client/src/views/templates/stage-resource-fields.js";
import { TemplateForm } from "../client/src/views/templates/template-form.js";
import { blankEditor } from "../client/src/views/templates/draft.js";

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
    id: "prj_active", name: "Atlas", summary: "", defaultTemplateId: null, defaultConnectionId: "con_mac", defaultCwd: "/atlas",
    worktreeBase: null, worktreeEnabled: true, defaultModelCandidates: [], defaultPromptTemplate: "", isDefault: false, archivedAt: null, version: 0,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts: emptyCounts,
  },
  {
    id: "prj_archived", name: "Legacy App", summary: "", defaultTemplateId: null, defaultConnectionId: "con_mac", defaultCwd: "/legacy",
    worktreeBase: null, worktreeEnabled: true, defaultModelCandidates: [], defaultPromptTemplate: "", isDefault: false, archivedAt: "2026-02-01T00:00:00.000Z", version: 0,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts: emptyCounts,
  },
];

const templates: WorkflowTemplateDto[] = [{
  id: "tpl_1", name: "发布流", description: "", catalogConnectionId: "con_mac", maxRejects: 3, rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: true, version: 0,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", stages: [],
}];

describe("Attempt 3 UI regressions (#C14 R2-B7 + Important #6)", () => {
  it("R2-B7a + Important #6: blocks silent pool drop on 409 concurrent delete and preserves unsaved schedulingPolicy draft", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let settings: SchedulingSettingsDto = {
      schedulingPolicy: "continue_current",
      version: 1,
      updatedAt: "2026-12-20T00:00:00.000Z",
      resourcePools: [
        { id: "rpl_gpu", name: "Cloud GPU", scope: "global", targetId: null, capacity: 2, release: "run" },
        { id: "rpl_keep", name: "Keep Pool", scope: "global", targetId: null, capacity: 1, release: "stage" },
      ],
      poolUsage: [
        { poolId: "rpl_gpu", partitionId: null, capacity: 2, used: 0, remaining: 2 },
        { poolId: "rpl_keep", partitionId: null, capacity: 1, used: 0, remaining: 1 },
      ],
    };
    const patches: unknown[] = [];
    let firstPatch = true;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/settings/scheduling" && method === "GET") return Response.json(settings);
      if (url === "/api/settings/scheduling" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push(body);
        if (firstPatch) {
          firstPatch = false;
          // Another client deleted rpl_gpu concurrently.
          settings = {
            ...settings,
            version: 2,
            resourcePools: settings.resourcePools.filter((p) => p.id !== "rpl_gpu"),
            poolUsage: (settings.poolUsage ?? []).filter((u) => u.poolId !== "rpl_gpu"),
          };
          return Response.json({ error: { code: "conflict", message: "版本冲突" } }, { status: 409 });
        }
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
    await act(async () => { await Promise.resolve(); });

    // Select an unsaved schedulingPolicy draft ("earlier_first") before opening pool dialog.
    const ruleSelect = host.querySelector('select[name="schedulingPolicy"]') as HTMLSelectElement | null;
    expect(ruleSelect).not.toBeNull();
    expect(ruleSelect!.value).toBe("continue_current");
    await act(async () => {
      ruleSelect!.value = "earlier_first";
      ruleSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(ruleSelect!.value).toBe("earlier_first");

    // Open edit dialog for Cloud GPU (first Edit button).
    const editButtons = [...host.querySelectorAll(".rp-cell-actions button")] as HTMLButtonElement[];
    expect(editButtons.length).toBeGreaterThanOrEqual(2);
    await act(async () => { editButtons[0]!.click(); });

    // Click Save -> triggers 409 conflict where rpl_gpu was deleted elsewhere.
    const form = document.querySelector(".resource-pool-dialog form") as HTMLFormElement;
    expect(form).not.toBeNull();
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await Promise.resolve(); });

    expect(patches).toHaveLength(1);
    const alertText = document.querySelector(".resource-pool-dialog [role='alert']")?.textContent ?? "";
    expect(alertText).toContain("已在别处被删除");
    // Unsaved schedulingPolicy draft must NOT be clobbered by 409 reload!
    expect(ruleSelect!.value).toBe("earlier_first");

    // Retry clicking Save -> must NOT send a 2nd PATCH that silently drops the pool or toast saved!
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await Promise.resolve(); });

    expect(patches).toHaveLength(1);
    expect(ruleSelect!.value).toBe("earlier_first");
    expect(document.body.textContent ?? "").not.toContain("已保存资源池");
    expect(document.querySelector(".resource-pool-dialog")).not.toBeNull();
  });

  it("R2-B7b + Important #6: collapses archived projects in scope=project Disclosure, resets per_project Disclosure across pool switches, and labels autoConfirm save dialog", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);

    const poolWithParts: ResourcePoolDto = {
      id: "rpl_parts", name: "Branch Lock", scope: "per_project", targetId: null, capacity: 1, release: "stage",
      partitionCapacities: [{ projectId: "prj_active", capacity: 2 }],
    };
    const poolWithoutParts: ResourcePoolDto = {
      id: "rpl_noparts", name: "Plain Per Project", scope: "per_project", targetId: null, capacity: 1, release: "stage",
    };

    const renderDialog = async (pool: ResourcePoolDto | null, autoConfirm: { mode: "save" | "delete"; poolName: string; count: number } | null = null) => {
      await act(async () => {
        view?.render(createElement(LanguageProvider, null, createElement(ResourcePoolDialog, {
          open: true,
          pool,
          connections,
          projects,
          templates,
          busy: false,
          serverError: null,
          autoConfirm,
          onClearServerError: () => undefined,
          onOpenChange: () => undefined,
          onSubmit: async () => undefined,
          onConfirmAuto: async () => undefined,
          onCancelAutoConfirm: () => undefined,
        })));
      });
    };

    // 1) Open per_project pool WITH overrides -> Disclosure starts open.
    await renderDialog(poolWithParts);
    const openDetails = document.querySelector(".rp-partitions-disclosure") as HTMLDetailsElement;
    expect(openDetails?.open).toBe(true);

    // 2) Switch directly to per_project pool WITHOUT overrides -> Disclosure MUST start collapsed (no stale partitions read).
    await renderDialog(poolWithoutParts);
    const collapsedDetails = document.querySelector(".rp-partitions-disclosure") as HTMLDetailsElement;
    expect(collapsedDetails?.open).toBe(false);

    // 3) autoConfirm mode="save" uses save-specific aria-label (not delete title).
    await renderDialog(poolWithoutParts, { mode: "save", poolName: "Plain Per Project", count: 2 });
    const confirmDialog = document.querySelector(".rp-delete-confirm[role='alertdialog']");
    expect(confirmDialog?.getAttribute("aria-label")).toBe("确认更改资源池");

    // 4) scope="project" hides archived projects from main <Select> and puts them in collapsed Disclosure.
    const projectPool: ResourcePoolDto = {
      id: "rpl_proj", name: "Project Cap", scope: "project", targetId: "prj_active", capacity: 2, release: "run",
    };
    await renderDialog(projectPool);
    const mainSelect = document.querySelector('select[name="poolTarget"]') as HTMLSelectElement;
    expect(mainSelect).not.toBeNull();
    expect(mainSelect.querySelector("optgroup")).toBeNull();
    const mainOptionValues = [...mainSelect.options].map((o) => o.value);
    expect(mainOptionValues).toContain("prj_active");
    expect(mainOptionValues).not.toContain("prj_archived");

    const archivedDisclosure = document.querySelector(".rp-archived-disclosure") as HTMLDetailsElement;
    expect(archivedDisclosure).not.toBeNull();
    expect(archivedDisclosure.open).toBe(false);
    const archivedSelect = archivedDisclosure.querySelector('select[name="poolArchivedProjectTarget"]') as HTMLSelectElement;
    expect([...archivedSelect.options].map((o) => o.value)).toContain("prj_archived");
  });

  it("Important #6: SlotWaitCard unknown state uses unknown aria-label, TemplateForm adopts async projects, and StageResourceFields surfaces pool load errors", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);

    // 1) SlotWaitCard in unknown-only mode (slotWait === null)
    const unknownResume: ResourceResumeDto = {
      kind: "brief_continue",
      messageId: "brief-continue:b1:v1:run1",
      phase: "unknown",
      updatedAt: "2026-12-26T00:00:00.000Z",
      unknownSince: "2026-12-26T00:00:00.000Z",
      hostName: "Mac Studio",
      canReconcile: true,
      blockReason: null,
    };
    const stageReadout: StageResourceReadoutDto = {
      hostWeight: 2,
      hostName: "Mac Studio",
      hostPoolConfigured: true,
      items: [{
        poolId: "rpl_host",
        name: "Mac Studio",
        scope: "host",
        targetName: "Mac Studio",
        partitionId: null,
        release: "run",
        required: 2,
        held: 2,
        source: "host",
      }],
    };
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(SlotWaitCard, {
        slotWait: null,
        resourceResume: unknownResume,
        currentStageResources: stageReadout,
      })));
    });
    const region = host.querySelector(".slot-wait-card[role='region']");
    expect(region?.getAttribute("aria-label")).toBe("待核查");

    // 2) StageResourceFields shows load error alert and "资源池未加载" instead of "已删除的资源池"
    const draft = blankEditor();
    draft.stages[0]!.resourceClaims = [{ key: "c1", poolId: "rpl_existing", cost: "1" }];
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(StageResourceFields, {
        stage: draft.stages[0]!,
        connections,
        resourcePools: [],
        resourcePoolsLoaded: false,
        resourcePoolsError: "network timeout",
        previewProject: null,
        templateId: null,
        onChange: () => undefined,
      })));
    });
    expect(host.querySelector("[role='alert']")?.textContent).toContain("资源池列表加载失败");
    expect(host.textContent).toContain("资源池未加载（rpl_existing）");
    expect(host.textContent).not.toContain("已删除的资源池");

    // 3) TemplateForm adopts first active project when projects load asynchronously after mount
    const pools: ResourcePoolDto[] = [
      { id: "rpl_g", name: "GPU", scope: "global", targetId: null, capacity: 2, release: "run" },
    ];
    const renderForm = async (projList: ProjectDto[]) => {
      await act(async () => {
        view?.render(createElement(LanguageProvider, null, createElement(TemplateForm, {
          editor: blankEditor(),
          templates,
          connections,
          roles: [],
          projects: projList,
          resourcePools: pools,
          busy: false,
          duplicateName: false,
          reviewHeading: createRef<HTMLHeadingElement>(),
          onChange: () => undefined,
          onSave: () => undefined,
          onCancel: () => undefined,
          onCopy: () => undefined,
          onDelete: () => undefined,
        })));
      });
    };
    await renderForm([]);
    await renderForm(projects);
    const previewSelect = host.querySelector(".template-preview-project select") as HTMLSelectElement;
    expect(previewSelect).not.toBeNull();
    expect(previewSelect.value).toBe("prj_active");
  });
});
