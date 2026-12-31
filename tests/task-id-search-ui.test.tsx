// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { LinksPanel } from "../client/src/views/detail/links.js";
import type { MetaDto } from "../shared/dto/common.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  act(() => { view?.unmount(); });
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => { view?.render(node); });
}

async function tick(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeTask(partial: Partial<TaskDto> & { id: string }): TaskDto {
  return {
    projectId: "prj_1",
    projectName: "Folio",
    title: partial.id,
    description: "",
    status: "backlog",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "HiddenLegacyOwner",
    ownerAgentKey: null,
    reviewerName: "HiddenLegacyReviewer",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    priority: "none",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    autoRejectCount: 0,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageName: null,
    currentStagePosition: null,
    stageCount: 0,
    linkCount: 0,
    ...partial,
  };
}

function project(): ProjectDto {
  return {
    id: "prj_1",
    name: "Folio",
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    isDefault: false,
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}

describe("task ID search UI", () => {
  it("shows monospace task IDs in global search options and opens the exact ID hit on Enter", async () => {
    const target = makeTask({ id: "tsk_SampleId9xK2", title: "目标任务", projectName: "Folio" });
    const referrer = makeTask({ id: "tsk_NewerRef1234", title: "引用任务", projectName: "其他项目", description: "see tsk_SampleId9xK2" });
    const openedUrls: string[] = [];

    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      openedUrls.push(raw);
      const path = raw.split("?")[0] ?? raw;
      const body = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
      const meta: MetaDto = { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
      if (path.endsWith("/api/meta")) return body(meta);
      if (path.endsWith("/api/auth/me")) return body({ humanName: "Owner", csrf: "csrf" });
      if (path.endsWith("/api/projects")) return body({ projects: [project()] });
      if (path.endsWith("/api/tasks") && raw.includes("q=")) return body({ tasks: [target, referrer] });
      if (path.endsWith("/api/tasks")) return body({ tasks: [target, referrer] });
      if (path.endsWith("/api/inbox")) return body({ items: [] });
      if (path.endsWith("/api/connections")) return body({ connections: [] });
      if (path.endsWith("/api/tokens")) return body({ tokens: [] });
      if (path.endsWith("/api/templates")) return body({ templates: [] });
      if (path.includes("/api/tasks/tsk_SampleId9xK2")) {
        return body({ task: target, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
      }
      return body({});
    });

    mount(createElement(App));
    for (let i = 0; i < 20 && !document.querySelector(".hz-search"); i += 1) await tick();
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-search")?.click());
    for (let i = 0; i < 20 && !document.querySelector("input.search"); i += 1) await tick();
    const input = document.querySelector<HTMLInputElement>("input.search");
    expect(input).toBeTruthy();
    expect(input?.getAttribute("placeholder")).toBe("搜索任务、ID、项目");
    expect(input?.getAttribute("aria-label")).toBe("搜索任务、ID、说明、项目");

    await act(async () => {
      setInputValue(input!, "  tsk_SampleId9xK2  ");
    });
    await tick(320);
    for (let i = 0; i < 20 && !document.getElementById("search-opt-tsk_SampleId9xK2"); i += 1) await tick();

    const first = document.getElementById("search-opt-tsk_SampleId9xK2");
    expect(first).toBeTruthy();
    expect(first?.querySelector(".search-option-id.mono")?.textContent).toBe("tsk_SampleId9xK2");
    expect(first?.querySelector(".search-option-project")?.textContent).toBe("Folio");

    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await tick();
    expect(openedUrls.some((url) => url.includes("/api/tasks/tsk_SampleId9xK2"))).toBe(true);
    expect(openedUrls.some((url) => url.includes("/api/tasks/tsk_NewerRef1234"))).toBe(false);
  });

  it("filters and ranks LinksPanel candidates by task ID without false-matching short words or legacy names", async () => {
    const target = makeTask({ id: "tsk_SampleId9xK2", title: "Alpha target", projectName: "Core", updatedAt: "2026-01-01T00:00:00.000Z" });
    const fragment = makeTask({ id: "tsk_xxSampleId9xK2", title: "Fragment candidate", projectName: "Core", updatedAt: "2026-01-02T00:00:00.000Z" });
    const titleHit = makeTask({ id: "tsk_other1234567", title: "Mentions SampleId9xK2", projectName: "Other", updatedAt: "2026-01-05T00:00:00.000Z" });
    const shortHit = makeTask({ id: "tsk_ui1id2db3pr4", title: "Unrelated", projectName: "Other", updatedAt: "2026-01-03T00:00:00.000Z" });

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ tasks: [titleHit, shortHit, fragment, target] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    mount(createElement(LanguageProvider, null, createElement(LinksPanel, {
      taskId: "tsk_current",
      links: [],
      stages: [],
      onOpen: () => {},
      onChanged: async () => {},
    })));
    for (let i = 0; i < 20 && document.querySelectorAll(".links-panel select")[1]?.querySelectorAll("option").length !== 5; i += 1) {
      await tick();
    }

    const search = document.querySelector<HTMLInputElement>(".links-panel input");
    const targetSelect = document.querySelectorAll<HTMLSelectElement>(".links-panel select")[1];
    expect(search?.getAttribute("placeholder")).toBe("标题、ID 或项目");

    const optionValues = () => [...(targetSelect?.querySelectorAll("option") ?? [])].map((opt) => opt.value).filter(Boolean);

    await act(async () => { setInputValue(search!, "  SampleId9xK2  "); });
    expect(optionValues()).toEqual(["tsk_SampleId9xK2", "tsk_xxSampleId9xK2", "tsk_other1234567"]);

    await act(async () => { setInputValue(search!, "tsk_samp"); });
    expect(optionValues()).toEqual(["tsk_SampleId9xK2"]);

    await act(async () => { setInputValue(search!, "ui"); });
    expect(optionValues()).toEqual([]);

    await act(async () => { setInputValue(search!, "HiddenLegacyOwner"); });
    expect(optionValues()).toEqual([]);
  });
});
