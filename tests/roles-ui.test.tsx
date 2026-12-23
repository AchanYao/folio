// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoleDto, RoleReferencesDto } from "../shared/dto/role.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Roles } from "../client/src/views/roles.js";
import { StageEditor } from "../client/src/views/templates/stage-editor.js";
import { TemplateImportDiff } from "../client/src/views/template-import-diff.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import { blankStage } from "../client/src/views/templates/draft.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(node: ReactElement, language: "zh-CN" | "en" = "zh-CN") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("folio.interface-language", language);
  const host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
  act(() => {
    view?.render(createElement(LanguageProvider, null, node));
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

function setFieldValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const sampleRole: RoleDto = {
  id: "rol_review",
  name: "独立代码审查员",
  description: "专注 diff 审查与风险识别",
  systemPrompt: "你是独立代码审查员，只读检查改动风险。",
  version: 1,
  templateStageCount: 1,
  activeTaskStageCount: 1,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-22T10:00:00.000Z",
};

const unusedRole: RoleDto = {
  id: "rol_unused",
  name: "文档编辑",
  description: "",
  systemPrompt: "保持文档清晰简洁。",
  version: 0,
  templateStageCount: 0,
  activeTaskStageCount: 0,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-21T10:00:00.000Z",
};

describe("global roles Web UI", () => {
  it("handles /roles master-detail, 409 conflict draft preservation, delete blocking vs allowed, and narrow toggle", async () => {
    let currentRoles = [sampleRole, unusedRole];
    const refsById: Record<string, RoleReferencesDto> = {
      rol_review: {
        roleId: "rol_review",
        templateStages: [{ templateId: "tpl_1", templateName: "标准研发", stageId: "wst_1", stageName: "审查", position: 1 }],
        activeTaskStages: [{ taskId: "tsk_1", taskTitle: "重构登录", taskStatus: "in_progress", stageId: "tstg_1", stageName: "审查", position: 1 }],
      },
      rol_unused: { roleId: "rol_unused", templateStages: [], activeTaskStages: [] },
    };
    let patchAttempts = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, window.location.origin);
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/roles" && method === "GET") {
        return Response.json({ roles: currentRoles });
      }
      if (url.pathname === "/api/roles/rol_review/references" && method === "GET") {
        return Response.json(refsById.rol_review);
      }
      if (url.pathname === "/api/roles/rol_unused/references" && method === "GET") {
        return Response.json(refsById.rol_unused);
      }
      if (url.pathname === "/api/roles/rol_review" && method === "PATCH") {
        patchAttempts += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { version: number; description: string };
        if (patchAttempts === 1) {
          currentRoles = [{ ...sampleRole, version: 2, description: "远程新简介" }, unusedRole];
          return Response.json({ error: { code: "conflict", message: "Version conflict." } }, { status: 409 });
        }
        expect(body.version).toBe(2);
        expect(body.description).toBe("我的未保存草稿");
        const saved = { ...sampleRole, version: 3, description: body.description };
        currentRoles = [saved, unusedRole];
        return Response.json({ role: saved });
      }
      if (url.pathname === "/api/roles/rol_unused" && method === "DELETE") {
        currentRoles = [sampleRole];
        return Response.json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    }));

    mount(<Roles />);
    await flush();

    // Master list renders count cap & references disclosure
    expect(document.body.textContent).toContain("2 / 200");
    expect(document.body.textContent).toContain("独立代码审查员");
    expect(document.body.textContent).toContain("重构登录");

    // Mobile list/detail toggle state
    const master = document.querySelector(".roles-master");
    expect(master?.getAttribute("data-mobile-view")).toBe("list");
    const rowBtn = [...document.querySelectorAll<HTMLButtonElement>("button.role-row")][0]!;
    act(() => rowBtn.click());
    await flush();
    expect(master?.getAttribute("data-mobile-view")).toBe("detail");

    // Edit & hit 409 conflict: draft must be preserved and adopt-latest-version button offered
    const editBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "编辑")!;
    act(() => editBtn.click());
    await flush();
    const descArea = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="简介"]')!;
    setFieldValue(descArea, "我的未保存草稿");
    const saveBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "保存修改")!;
    act(() => saveBtn.click());
    await flush();

    expect(document.body.textContent).toContain("409");
    expect(descArea.value).toBe("我的未保存草稿");
    const adoptBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("更新基线至 v2"))!;
    act(() => adoptBtn.click());
    await flush();
    expect(descArea.value).toBe("我的未保存草稿");
    act(() => saveBtn.click());
    await flush();
    expect(document.body.textContent).toContain("我的未保存草稿");

    // Delete dialog blocks referenced role (confirm button disabled)
    const delBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "删除")!;
    act(() => delBtn.click());
    await flush();
    expect(document.querySelector("[role='dialog']")?.textContent).toContain("标准研发");
    const blockedConfirm = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((b) => b.textContent === "确认删除")!;
    expect(blockedConfirm.disabled).toBe(true);
    const closeDialog = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((b) => b.textContent === "关闭")!;
    act(() => closeDialog.click());
    await flush();

    // Switch to unused role and confirm delete succeeds
    const unusedRow = [...document.querySelectorAll<HTMLButtonElement>("button.role-row")].find((b) => b.textContent?.includes("文档编辑"))!;
    act(() => unusedRow.click());
    await flush();
    const delUnused = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "删除")!;
    act(() => delUnused.click());
    await flush();
    const confirmDel = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((b) => b.textContent === "确认删除")!;
    act(() => confirmDel.click());
    await flush();
    expect(document.body.textContent).not.toContain("文档编辑");
  });

  it("renders agent-only role picker with 1-line summary and non-native fallback warning in StageEditor", () => {
    const agentStage = {
      ...blankStage("agent"),
      name: "审查",
      roleId: sampleRole.id,
      roleName: sampleRole.name,
      candidates: [{ key: "cand_1", provider: "copilot/gpt-4.1", modeId: "", thinkingOptionId: "" }],
    };
    mount(
      <StageEditor
        stage={agentStage}
        index={0}
        stageCount={1}
        earlier={[]}
        canDelete={false}
        followerName={null}
        connections={[]}
        catalogConnectionId=""
        catalogFor={() => null}
        catalogError={null}
        catalogBusy={false}
        importing={false}
        roles={[sampleRole]}
        onFetch={() => {}}
        onChange={() => {}}
        onMove={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(document.body.textContent).toContain("挂载角色");
    expect(document.body.textContent).toContain("专注 diff 审查与风险识别");
    expect(document.body.textContent).toContain("copilot/gpt-4.1");
    expect(document.body.textContent).toContain("降级附带至首条阶段提示词");

    // Hidden on human_only stages
    const humanStage = { ...blankStage("human_only"), name: "人工验收" };
    view?.unmount();
    view = null;
    document.body.replaceChildren();
    mount(
      <StageEditor
        stage={humanStage}
        index={0}
        stageCount={1}
        earlier={[]}
        canDelete={false}
        followerName={null}
        connections={[]}
        catalogConnectionId=""
        catalogFor={() => null}
        catalogError={null}
        catalogBusy={false}
        importing={false}
        roles={[sampleRole]}
        onFetch={() => {}}
        onChange={() => {}}
        onMove={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(document.body.textContent).not.toContain("挂载角色");
  });

  it("displays matched/unmatched/preserved role diff in TemplateImportDiff", () => {
    mount(
      <TemplateImportDiff
        language="zh-CN"
        diff={{
          policy: [],
          stages: [],
        }}
        impacts={null}
        localOverridePositions={[]}
        roleMatches={[{
          position: 0,
          stageName: "实现",
          roleName: null,
          status: "preserved",
          matchedRoleId: sampleRole.id,
          matchedRoleName: sampleRole.name,
          previousRoleId: sampleRole.id,
          previousRoleName: sampleRole.name,
        }]}
      />,
    );
    expect(document.body.textContent).toContain("保留既有");
    expect(document.body.textContent).toContain("独立代码审查员");
  });

  it("shows stage role, deleted-role historical name, and prompt_fallback badge only on fallback runs in Pipeline", () => {
    const baseStage: TaskStageDto = {
      id: "tstg_1",
      taskId: "tsk_1",
      sourceStageId: null,
      position: 0,
      name: "代码审查",
      kind: "agent",
      promptTemplate: "检查变更",
      connectionId: "con_1",
      cwd: "/repo",
      provider: "copilot/gpt-4.1",
      modeId: null,
      thinkingOptionId: null,
      modelCandidates: [{ provider: "copilot/gpt-4.1", modeId: null, thinkingOptionId: null }],
      isolateWorkspace: false,
      delaySeconds: null,
      timeoutSeconds: null,
      timeoutEscalation: null,
      waitUntil: null,
      waitUntilTime: null,
      waitTimezone: null,
      autoAdvance: true,
      defaultRejectPosition: null,
      allowAgentEditTask: false,
      allowAgentSpawnTasks: false,
      allowAgentEditFutureStages: false,
      allowAgentSubmitSetupProposal: false,
      allowAgentDispatch: false,
      maxConcurrency: null,
      concurrencyKey: null,
      roleId: "rol_deleted",
      roleName: null,
      status: "delivered",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:05:00.000Z",
    };
    const fallbackRun: StageRunDto = {
      id: "run_1",
      taskId: "tsk_1",
      taskStageId: "tstg_1",
      attempt: 1,
      kind: "agent",
      status: "delivered",
      connectionId: "con_1",
      paseoAgentId: "agt_1",
      paseoAgentTitle: "Reviewer",
      paseoWorkspaceId: null,
      provider: "copilot/gpt-4.1",
      candidateIndex: 0,
      fallbackHistory: [],
      cwd: "/repo",
      wakeAt: null,
      deliverySummary: "ok",
      deliveredBy: "Agent",
      lastMessage: null,
      error: null,
      workspaceRestoreSuggested: false,
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: "2026-12-20T00:05:00.000Z",
      updatedAt: "2026-12-20T00:05:00.000Z",
      spawnNonce: null,
      unreconciled: false,
      autoRejectParked: false,
      paseoUnreachableAt: null,
      paseoUnreachableReason: null,
      usage: null,
      timeoutEscalatedAt: null,
      timeoutSnoozedUntil: null,
      timeoutEscalationCount: 0,
      roleId: "rol_deleted",
      roleName: "历史审查员",
      roleVersion: 3,
      rolePromptDelivery: "prompt_fallback",
    };

    mount(
      <Pipeline
        stages={[baseStage]}
        runs={[fallbackRun]}
        currentStageId="tstg_1"
        currentRunId="run_1"
        autoRejectCount={0}
        reuseStageAgent={false}
        maxRejects={3}
        onResetRejectCount={async () => {}}
        onSavePolicy={async () => {}}
      />,
    );

    expect(document.body.textContent).toContain("历史审查员（已删除）");
    expect(document.body.textContent).toContain("v3");
    expect(document.body.textContent).toContain("提示词降级注入");
  });
});
