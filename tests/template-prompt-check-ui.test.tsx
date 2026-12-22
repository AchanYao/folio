// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Templates } from "../client/src/views/templates.js";
import { analyzeTemplatePrompts } from "../shared/template-prompt-lint.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";

const SHARED = "请在修改前先确认仓库规范文档、基线分支与定向测试范围，不要引入无关的重构或未确认的新依赖项。";
const LONG = "L".repeat(3020);

function makeStage(id: string, templateId: string, position: number, name: string, promptTemplate: string) {
  return {
    id,
    templateId,
    position,
    name,
    kind: "human_only" as const,
    promptTemplate,
    connectionId: null,
    cwd: null,
    provider: null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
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
    maxConcurrency: null,
    concurrencyKey: null,
    createdAt: "",
    updatedAt: "",
  };
}

const cleanTemplate: WorkflowTemplateDto = {
  id: "tpl_clean",
  name: "Clean Template",
  description: "",
  catalogConnectionId: null,
  maxRejects: 3,
  rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
  version: 0,
  createdAt: "",
  updatedAt: "",
  stages: [makeStage("stg_c1", "tpl_clean", 0, "Review", "简短说明")],
};

const referenceTemplate: WorkflowTemplateDto = {
  id: "tpl_ref",
  name: "Ref Template",
  description: "",
  catalogConnectionId: null,
  maxRejects: 3,
  rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
  version: 0,
  createdAt: "",
  updatedAt: "",
  stages: [makeStage("stg_r1", "tpl_ref", 0, "Base Stage", `- ${SHARED}`)],
};

const noisyTemplate: WorkflowTemplateDto = {
  id: "tpl_noisy",
  name: "Noisy Template",
  description: "",
  catalogConnectionId: null,
  maxRejects: 3,
  rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
  version: 0,
  createdAt: "",
  updatedAt: "",
  stages: [
    makeStage("stg_n1", "tpl_noisy", 0, "First Stage", `- ${SHARED}\n\n- ${SHARED}`),
    makeStage("stg_n2", "tpl_noisy", 1, "Long Stage", LONG),
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
});

it("keeps clean templates quiet and supports live check, stage jump, hint, and non-blocking save expansion", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  const savedCheck = analyzeTemplatePrompts(
    {
      id: noisyTemplate.id,
      name: noisyTemplate.name,
      stages: noisyTemplate.stages.map((s) => ({ position: s.position, name: s.name, promptTemplate: s.promptTemplate })),
    },
    [{ id: referenceTemplate.id, name: referenceTemplate.name, stages: referenceTemplate.stages.map((s) => ({ position: s.position, name: s.name, promptTemplate: s.promptTemplate })) }],
  );

  vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    if (path === "/api/templates" && !init) return { templates: [cleanTemplate, referenceTemplate, noisyTemplate] };
    if (path.endsWith("/audits")) return { audits: [] };
    if (path === `/api/templates/${noisyTemplate.id}` && init?.method === "PATCH") {
      return { template: noisyTemplate, promptCheck: savedCheck };
    }
    if (path === `/api/templates/${noisyTemplate.id}/task-migration/preview`) {
      return { migration: { templateId: noisyTemplate.id, results: [] } };
    }
    throw new Error(`unexpected ${path}`);
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const rowButtons = () => [...host.querySelectorAll<HTMLButtonElement>("button.row-link")];
  const findButton = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === label);

  try {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Templates connections={[{ id: "con_1", name: "Local" } as ConnectionDto]} />
        </LanguageProvider>,
      );
    });

    // Clean template has zero warning panel and no badges inside left-rail .row-link.
    expect(host.querySelector(".prompt-check-panel")).toBeNull();
    expect(rowButtons().every((btn) => btn.querySelector(".ui-badge") === null)).toBe(true);

    // Select noisy template in read-only detail view -> collapsed disclosure.
    await act(async () => {
      rowButtons().find((btn) => btn.textContent?.includes("Noisy Template"))?.click();
    });
    const detailPanel = host.querySelector<HTMLDetailsElement>(".prompt-check-panel");
    expect(detailPanel).not.toBeNull();
    expect(detailPanel?.open).toBe(false);

    // Enter editor -> panel starts collapsed; left stage index stays clean.
    await act(async () => {
      findButton("编辑模板")?.click();
    });
    const editPanel = host.querySelector<HTMLDetailsElement>(".template-editor .prompt-check-panel");
    expect(editPanel).not.toBeNull();
    expect(editPanel?.open).toBe(false);
    expect(editPanel?.textContent).toContain("提示词检查提醒");
    expect(editPanel?.textContent).toContain("同模板 1 · 跨模板 1 · 超长 1");

    // Expand panel and jump to the long stage (Stage 2).
    await act(async () => {
      editPanel?.querySelector("summary")?.click();
    });
    const jumpLong = [...host.querySelectorAll<HTMLButtonElement>(".prompt-check-panel button.template-import-jump")]
      .find((btn) => btn.textContent?.includes("2. Long Stage"));
    expect(jumpLong).toBeDefined();
    await act(async () => {
      jumpLong?.click();
    });

    // Verify StageEditor switched to Long Stage and shows the Field.hint.
    const hint = host.querySelector(".stage-box .field-hint");
    expect(hint?.textContent).toContain("3020");
    expect(hint?.textContent).toContain("3000");

    // Save template -> non-blocking, closes editor, auto-expands detail panel once.
    await act(async () => {
      findButton("保存模板")?.click();
    });
    expect(host.querySelector(".template-editor")).toBeNull();
    const afterSavePanel = host.querySelector<HTMLDetailsElement>(".prompt-check-panel");
    expect(afterSavePanel).not.toBeNull();
    expect(afterSavePanel?.open).toBe(true);
    expect(afterSavePanel?.textContent).toContain("Ref Template");

    // [I1] Switching to another template and back must reset autoOpen to collapsed.
    await act(async () => {
      rowButtons().find((btn) => btn.textContent?.includes("Clean Template"))?.click();
    });
    expect(host.querySelector(".prompt-check-panel")).toBeNull();
    await act(async () => {
      rowButtons().find((btn) => btn.textContent?.includes("Noisy Template"))?.click();
    });
    const revisitedPanel = host.querySelector<HTMLDetailsElement>(".prompt-check-panel");
    expect(revisitedPanel).not.toBeNull();
    expect(revisitedPanel?.open).toBe(false);

    // [AC3] Clicking a stage jump button in read-only detail mode enters edit mode at that stage and scrolls .console-frame into view.
    await act(async () => {
      revisitedPanel?.querySelector("summary")?.click();
    });
    const detailJumpLong = [...host.querySelectorAll<HTMLButtonElement>(".prompt-check-panel button.template-import-jump")]
      .find((btn) => btn.textContent?.includes("2. Long Stage"));
    expect(detailJumpLong).toBeDefined();
    expect(revisitedPanel?.textContent).toContain("共涉及 2 个模板（含当前）");
    await act(async () => {
      detailJumpLong?.click();
    });
    expect(host.querySelector(".template-editor")).not.toBeNull();
    expect(host.querySelector(".stage-box .field-hint")?.textContent).toContain("3020");
  } finally {
    await act(async () => root.unmount());
  }
});

it("refreshes promptCheck immediately after import-update overwrites a saved template (dirty->clean and clean->dirty)", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  const dirtyT1: WorkflowTemplateDto = {
    ...noisyTemplate,
    id: "tpl_imp_target",
    name: "Import Target",
    updatedAt: "2026-12-20T01:00:00.000Z",
    stages: [makeStage("stg_t1", "tpl_imp_target", 0, "Stage A", `- ${SHARED}\n\n- ${SHARED}`)],
  };
  const cleanT1: WorkflowTemplateDto = {
    ...dirtyT1,
    updatedAt: "2026-12-20T02:00:00.000Z",
    stages: [makeStage("stg_t1", "tpl_imp_target", 0, "Stage A", "已清理的简短提示词")],
  };
  const reDirtyT1: WorkflowTemplateDto = {
    ...dirtyT1,
    updatedAt: "2026-12-20T03:00:00.000Z",
    stages: [makeStage("stg_t1", "tpl_imp_target", 0, "Stage A", `- ${SHARED}\n\n- ${SHARED}`)],
  };

  const dirtyCheck = analyzeTemplatePrompts(
    { id: dirtyT1.id, name: dirtyT1.name, stages: dirtyT1.stages.map((s) => ({ position: s.position, name: s.name, promptTemplate: s.promptTemplate })) },
    [],
  );
  const cleanCheck = analyzeTemplatePrompts(
    { id: cleanT1.id, name: cleanT1.name, stages: cleanT1.stages.map((s) => ({ position: s.position, name: s.name, promptTemplate: s.promptTemplate })) },
    [],
  );

  let patchStep = 0;
  let stored: WorkflowTemplateDto = dirtyT1;

  vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    if (path === "/api/templates" && !init) return { templates: [stored] };
    if (path.endsWith("/audits")) return { audits: [] };
    if (path.startsWith("/api/templates/import/preview?targetTemplateId=")) {
      return {
        mode: "update",
        target: { id: dirtyT1.id, name: dirtyT1.name, version: stored.version },
        template: {
          name: dirtyT1.name,
          description: "",
          maxRejects: 3,
          rejectLimitPrompt: "",
          archiveAgentOnStageDeliver: false,
          archiveWorkspaceOnWorkflowComplete: false,
          reuseStageAgent: false,
          stages: (patchStep === 1 ? cleanT1 : reDirtyT1).stages.map((s) => ({
            position: s.position,
            name: s.name,
            kind: s.kind,
            promptTemplate: s.promptTemplate,
            modelCandidates: [],
            isolateWorkspace: false,
            autoAdvance: true,
            defaultRejectPosition: null,
            allowAgentEditTask: false,
            allowAgentSpawnTasks: false,
            allowAgentEditFutureStages: false,
          })),
        },
        diff: {
          policy: [],
          stages: [],
          hasChanges: true,
        },
        impacts: {
          projectDefaults: [],
          eventSourceDefaults: [],
          eventSourceRoutingRules: [],
          unboundPreferenceTaskCount: 0,
          boundTaskCount: 0,
        },
        localOverridePositions: [],
      };
    }
    if (path === `/api/templates/${dirtyT1.id}` && init?.method === "PATCH") {
      patchStep += 1;
      if (patchStep === 1) {
        stored = dirtyT1;
        return { template: dirtyT1, promptCheck: dirtyCheck };
      }
      if (patchStep === 2) {
        stored = cleanT1;
        return { template: cleanT1, promptCheck: cleanCheck };
      }
      stored = reDirtyT1;
      return { template: reDirtyT1, promptCheck: dirtyCheck };
    }
    if (path === `/api/templates/${dirtyT1.id}/task-migration/preview`) {
      return { migration: { templateId: dirtyT1.id, results: [] } };
    }
    throw new Error(`unexpected ${path}`);
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const findButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === label);
  const setValue = async (el: HTMLTextAreaElement | HTMLSelectElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  };

  async function runImportUpdate() {
    await act(async () => {
      findButton("导入模板")?.click();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const textarea = dialog!.querySelector("textarea")!;
    const select = dialog!.querySelector("select")!;
    await setValue(textarea, '{"format":"folio.workflow-template","schemaVersion":1}');
    await act(async () => {
      select.focus();
    });
    await setValue(select, dirtyT1.id);
    expect(select.value).toBe(dirtyT1.id);
    const reviewBtn = findButton("核对模板");
    expect(reviewBtn).toBeDefined();
    await act(async () => {
      reviewBtn!.click();
    });
    const confirmBtn = findButton("确认更新");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
  }

  try {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Templates connections={[{ id: "con_1", name: "Local" } as ConnectionDto]} />
        </LanguageProvider>,
      );
    });

    // Save dirty template first so savedCheck caches the warning result (autoOpen: true).
    await act(async () => {
      findButton("编辑模板")?.click();
    });
    await act(async () => {
      findButton("保存模板")?.click();
    });
    expect(host.querySelector<HTMLDetailsElement>(".prompt-check-panel")?.open).toBe(true);

    // Dirty -> Clean via import-update: stale warning panel must vanish immediately.
    await runImportUpdate();
    expect(host.querySelector(".prompt-check-panel")).toBeNull();

    // Clean -> Dirty via import-update: new warning panel must appear and auto-open once.
    await runImportUpdate();
    const reopened = host.querySelector<HTMLDetailsElement>(".prompt-check-panel");
    expect(reopened).not.toBeNull();
    expect(reopened?.open).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders prompt check panel in English without hardcoded Chinese labels", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  const sharedEn = "Verify the repository guidelines, base branch, and targeted test scope before modifying any code.";
  const enRef: WorkflowTemplateDto = {
    ...referenceTemplate,
    id: "tpl_en_ref",
    name: "English Ref",
    stages: [makeStage("stg_er1", "tpl_en_ref", 0, "Base Stage", `- ${sharedEn}`)],
  };
  const enNoisy: WorkflowTemplateDto = {
    ...noisyTemplate,
    id: "tpl_en_noisy",
    name: "English Noisy",
    stages: [
      makeStage("stg_en1", "tpl_en_noisy", 0, "First Stage", `- ${sharedEn}\n\n- ${sharedEn}`),
      makeStage("stg_en2", "tpl_en_noisy", 1, "Long Stage", LONG),
    ],
  };

  vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    if (path === "/api/templates" && !init) return { templates: [enNoisy, enRef] };
    if (path.endsWith("/audits")) return { audits: [] };
    throw new Error(`unexpected ${path}`);
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <Templates connections={[{ id: "con_1", name: "Local" } as ConnectionDto]} />
        </LanguageProvider>,
      );
    });

    const panel = host.querySelector<HTMLDetailsElement>(".prompt-check-panel");
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("Prompt check warnings");
    expect(panel?.textContent).toContain("Repeated in this template");
    expect(panel?.textContent).toContain("Reused across templates");
    expect(panel?.textContent).toContain("Across 2 templates");
    expect(panel?.textContent).toContain("Long stage prompts");
    expect(panel?.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  } finally {
    await act(async () => root.unmount());
  }
});
