// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SetupProposalDto } from "../shared/dto/setup.js";
import { TaskDetail, type InboxDetailBridge } from "../client/src/views/detail.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";

const createdAt = "2026-12-14T00:00:00.000Z";
let root: Root | undefined;
let detailBody: Record<string, unknown>;
let posts: Array<{ path: string; body: unknown }> = [];

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  posts = [];
  vi.unstubAllGlobals();
});

it("shows the checklist, the unchecked-workflow warning, and hides the generic accept button", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  detailBody = taskDetail();
  installFetch();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<LanguageProvider><TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} /></LanguageProvider>);
  });
  expect(document.body.textContent).toContain("确认并创建所选项");
  expect(document.body.textContent).toContain("已存在，将跳过导入");
  const accept = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("验收完成"));
  expect(accept).toBeUndefined();
  const flow = document.querySelector("input[aria-label='常用流程']") as HTMLInputElement;
  await act(async () => {
    flow.click();
  });
  expect(document.body.textContent).toContain("该流程未勾选，项目仍会导入，但不设默认流程。");
  const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("确认并创建所选项"));
  await act(async () => confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(posts[0]?.path).toBe("/api/tasks/tsk_setup/setup-proposal/apply");
  expect(posts[0]?.body).toMatchObject({ selectedTemplateKeys: [], selectedProjectKeys: ["app"] });
});

it("resets the checklist when a new proposal revision arrives", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  detailBody = taskDetail();
  detailBody.setupProposal = revisionProposal(1, ["doc", "fix"]);
  installFetch();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />);
  });
  const dropped = document.querySelector("input[aria-label='文档整理']") as HTMLInputElement;
  await act(async () => { dropped.click(); });
  expect((document.querySelector("input[aria-label='文档整理']") as HTMLInputElement).checked).toBe(false);
  detailBody = { ...detailBody, setupProposal: revisionProposal(2, ["docs"]) };
  await act(async () => {
    root?.render(<TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={2} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />);
  });
  expect((document.querySelector("input[aria-label='文档整理']") as HTMLInputElement).checked).toBe(true);
  const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("确认并创建所选项"));
  await act(async () => confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(posts.at(-1)?.body).toMatchObject({ revision: 2, selectedTemplateKeys: ["docs"], selectedProjectKeys: ["app"] });
});

it("hides the import warning when the project itself is unchecked, and keeps an empty selection disabled", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  detailBody = taskDetail();
  installFetch();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />);
  });
  await act(async () => { (document.querySelector("input[aria-label='常用流程']") as HTMLInputElement).click(); });
  await act(async () => { (document.querySelector("input[aria-label='新目录']") as HTMLInputElement).click(); });
  expect(document.body.textContent).not.toContain("该流程未勾选，项目仍会导入，但不设默认流程。");
  expect(document.body.textContent).toContain("请至少勾选一项。");
  const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("确认并创建所选项")) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
});

it("can finish a partial result that has nothing left to retry, and locks the button while decisions are held", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  detailBody = taskDetail();
  const proposal = detailBody.setupProposal as SetupProposalDto;
  proposal.status = "partial_failed";
  proposal.templates[0]!.result = { status: "created", templateId: "tpl_done" };
  proposal.projects[0]!.result = { status: "created", projectId: "prj_done", binding: { status: "bound", templateId: "tpl_done" } };
  installFetch();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<LanguageProvider><TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} /></LanguageProvider>);
  });
  expect(document.body.textContent).toContain("Host: ");
  expect(document.body.textContent).not.toContain("Host：");
  const finish = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Nothing is unfinished")) as HTMLButtonElement;
  expect(finish.disabled).toBe(false);
  await act(async () => finish.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(posts.at(-1)?.path).toBe("/api/tasks/tsk_setup/setup-proposal/retry");
  expect(posts.at(-1)?.body).toMatchObject({ proposalId: "spp_1", revision: 1, expectedRunId: "run_human" });

  posts.length = 0;
  await act(async () => {
    root?.render(<LanguageProvider><TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} inbox={lockedInbox()} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} /></LanguageProvider>);
  });
  const held = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Nothing is unfinished")) as HTMLButtonElement;
  expect(held.disabled).toBe(true);
  await act(async () => held.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(posts).toHaveLength(0);
});

it("mentions only workflows when a proposal has no projects", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  detailBody = taskDetail();
  const proposal = detailBody.setupProposal as SetupProposalDto;
  proposal.projects = [];
  proposal.summary = "";
  installFetch();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<LanguageProvider><TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} /></LanguageProvider>);
  });
  const panel = () => document.querySelector<HTMLElement>(".setup-proposal")!;
  expect(panel().textContent).toContain("确认前不会新建或修改任何流程。");
  expect(panel().textContent).toContain("确认并创建所选流程");
  expect(panel().textContent).not.toContain("项目");
  expect(panel().textContent).not.toContain("建议导入");
  await act(async () => {
    [...panel().querySelectorAll("button")].find((button) => button.textContent?.includes("确认并创建所选流程"))?.click();
  });
  expect(posts.at(-1)?.body).toMatchObject({ selectedTemplateKeys: ["flow"], selectedProjectKeys: [] });

  detailBody = {
    ...detailBody,
    setupProposal: { ...proposal, revision: 2, status: "applying" },
  };
  await act(async () => {
    root?.render(<LanguageProvider><TaskDetail taskId="tsk_setup" projects={[]} connections={[]} revision={2} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} /></LanguageProvider>);
  });
  await vi.waitFor(() => expect(document.querySelector(".setup-proposal")?.textContent).toContain("正在创建所选流程"));
  expect(document.querySelector(".setup-proposal")?.textContent).not.toContain("项目");
});

function lockedInbox(): InboxDetailBridge {
  return {
    wide: true, item: null, handled: false, departed: false, index: null, total: 0, canPrevious: false, canNext: false, decisionsLocked: true,
    onPrevious() {}, onNext() {}, onExpand() {}, onInboxAction() {}, readCache: () => null, writeCache() {}, onFresh() {}, onBindLeaveGuard() {}, resetScroll() {},
  };
}

function revisionProposal(revision: number, templateKeys: string[]): SetupProposalDto {
  const base = proposal();
  return {
    ...base,
    revision,
    templates: templateKeys.map((key) => ({ ...base.templates[0]!, key, name: "文档整理" })),
    projects: [{ ...base.projects[0]!, templateKey: templateKeys[0]!, defaultTemplateName: "文档整理" }],
  };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (init?.method === "POST" && path.includes("/setup-proposal/")) {
      posts.push({ path, body: JSON.parse(String(init.body ?? "{}")) });
      return Response.json({ proposal: detailBody.setupProposal, advanced: false, warning: null });
    }
    if (path === "/api/tasks/tsk_setup") return Response.json(detailBody);
    return Response.json({});
  }));
}

function taskDetail(): Record<string, unknown> {
  return {
    task: {
      id: "tsk_setup", projectId: "prj_1", projectName: "Folio", title: "初始化", description: "",
      status: "in_progress", priority: "none", ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
      reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt,
      templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
      reuseStageAgent: false, currentStageId: "stg_human", currentRunId: "run_human", workflowState: "waiting_human",
      completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
      externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
      worktreeEnabled: null, worktreeBase: null,
    },
    acceptanceAction: { kind: "approve_final_stage", stageId: "stg_human", expectedRunId: "run_human" },
    artifacts: [], activity: [], associations: [], dispatches: [],
    stages: [stage("stg_agent", 0, "delivered"), stage("stg_human", 1, "active")],
    runs: [{
      id: "run_human", taskId: "tsk_setup", taskStageId: "stg_human", attempt: 1, kind: "human_only", status: "waiting_human",
      connectionId: null, paseoAgentId: null, paseoAgentTitle: null, provider: null, candidateIndex: 0, fallbackHistory: [],
      cwd: "", wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: createdAt,
      finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
      paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null,
      timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
    }],
    comments: [], attachments: [], links: [], currentWorkspace: null, costSummary: null, stageStopReason: null,
    setupProposal: proposal(),
  };
}

function stage(id: string, position: number, status: "delivered" | "active") {
  return {
    id, taskId: "tsk_setup", sourceStageId: null, position, name: position === 0 ? "整理" : "确认", kind: position === 0 ? "agent" : "human_only",
    promptTemplate: "", connectionId: null, cwd: "", provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [],
    isolateWorkspace: false, autoAdvance: false, delaySeconds: null, waitUntil: null, waitUntilTime: null, waitTimezone: null,
    defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: position === 0, maxConcurrency: null, concurrencyKey: null, status, createdAt, updatedAt: createdAt,
    timeoutSeconds: null, timeoutEscalation: null,
  };
}

function proposal(): SetupProposalDto {
  return {
    id: "spp_1", taskId: "tsk_setup", revision: 1, status: "pending_confirmation", summary: "建议导入一个目录",
    submittedByName: "整理", appliedByName: null, appliedAt: null, createdAt, updatedAt: createdAt,
    templates: [{
      key: "flow", name: "常用流程", description: "日常开发", rationale: "常用", catalogConnectionId: "con_1",
      connectionName: "本机", connectionMissing: false,
      stages: [{ position: 0, name: "开发", kind: "agent", promptTemplate: "把功能做完", modelCandidates: [{ provider: "omp/test-model", modeId: null, thinkingOptionId: null }] }],
      result: null,
    }],
    projects: [{
      key: "app", connectionId: "con_1", connectionName: "本机", connectionMissing: false, name: "新目录",
      defaultCwd: "/work/new", summary: "", rationale: "", templateKey: "flow", existingTemplateId: null,
      defaultTemplateName: "常用流程", existingProject: { id: "prj_old", name: "旧项目" }, result: null,
    }],
  };
}
