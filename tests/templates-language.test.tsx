// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { TemplateAuditPanel } from "../client/src/views/template-audit-panel.js";
import { Templates } from "../client/src/views/templates.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";

let root: Root | undefined;

async function mount(view: ReactNode, respond: (url: string, method: string, body: string | undefined) => unknown) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const result = respond(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
    if (result instanceof Response) return result;
    return Response.json(result);
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />{view}<Feedback /></LanguageProvider>));
  return host;
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(label: string) {
  const target = button(label);
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
}

async function choose(language: "en" | "zh-CN") {
  const picker = document.querySelector(".language-select") as HTMLSelectElement;
  await act(async () => {
    picker.value = language;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setValue(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
  control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

async function submit(scope: ParentNode = document) {
  const form = scope instanceof HTMLFormElement ? scope : scope.querySelector("form");
  expect(form).not.toBeNull();
  await act(async () => form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

const text = () => document.body.textContent ?? "";
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

function template(patch: Partial<WorkflowTemplateDto> & Pick<WorkflowTemplateDto, "id" | "name">): WorkflowTemplateDto {
  return {
    description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    stages: [], version: 0, createdAt: "", updatedAt: "", ...patch,
  };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders the template list and detail in English and switches the copy in place", async () => {
  const saved = template({
    id: "tpl_one", name: "发布", description: "",
    stages: [{ id: "stg_1", templateId: "tpl_one", position: 0, name: "核对", kind: "human_only", promptTemplate: "", connectionId: null, cwd: null, provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [], isolateWorkspace: false, autoAdvance: false, delaySeconds: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null, timeoutSeconds: null, timeoutEscalation: null, allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], createdAt: "", updatedAt: "" }],
  });
  await mount(<Templates connections={[]} />, (url) => {
    if (url === "/api/templates") return { templates: [saved, template({ id: "tpl_two", name: "另一个", stages: [saved.stages[0]!, { ...saved.stages[0]!, id: "stg_2", position: 1 }] })] };
    throw new Error(`Unexpected ${url}`);
  });
  expect(document.querySelector("h2")?.textContent).toBe("Templates");
  expect(button("Workflows")?.getAttribute("aria-pressed")).toBe("true");
  expect(button("Generate the standard 5-stage workflow")).toBeDefined();
  expect(button("Import template")).toBeDefined();
  expect(button("New template")).toBeDefined();
  expect(text()).toContain("1 stage");
  expect(text()).toContain("2 stages");
  expect(text()).toContain("No description");
  expect(text()).toContain("Human only");
  expect(text()).not.toMatch(/流程模板|个阶段|未填写说明/);
  await click("Edit template");
  expect(button("Save template")).toBeDefined();
  expect(text()).toContain("Stage name");
  expect(text()).not.toContain("Wait mode");
  await choose("zh-CN");
  expect(document.querySelector("h2")?.textContent).toBe("模板");
  expect(button("流程模板")?.getAttribute("aria-pressed")).toBe("true");
  expect(button("保存模板")).toBeDefined();
  expect(text()).toContain("1 个阶段");
  expect(text()).toContain("阶段名称");
  await choose("en");
  expect(document.querySelector("h2")?.textContent).toBe("Templates");
});

it("switches client validation and delay copy without resubmitting", async () => {
  await mount(<Templates connections={[]} />, (url) => {
    if (url === "/api/templates") return { templates: [] };
    throw new Error(`Unexpected ${url}`);
  });
  await click("New template");
  const stageKind = [...document.querySelectorAll("select")].find((item) => [...item.options].some((option) => option.value === "human_only"))!;
  await act(async () => setValue(stageKind, "delay"));
  expect(text()).toContain("Wait mode");
  expect(text()).toContain("Relative delay");
  expect(text()).toContain("Absolute time");
  expect(text()).toContain("Daily time");
  await submit();
  expect(text()).toContain("Template name must be 1 to 80 characters.");
  await choose("zh-CN");
  expect(text()).toContain("模板名称须为 1 到 80 个字符。");
  expect(text()).toContain("等待方式");
  expect(text()).toContain("相对延时");
  expect(text()).not.toContain("Template name must be 1 to 80 characters.");
  const name = document.querySelector<HTMLInputElement>("form input[required]")!;
  await act(async () => setValue(name, "发布"));
  await submit();
  expect(text()).toContain("阶段 1（未命名） · 阶段名称须为 1 到 80 个字符。");
  await choose("en");
  expect(text()).toContain("Stage 1 (Unnamed) · Stage name must be 1 to 80 characters.");
});

it("switches delete-reference counts, including English singular and plural", async () => {
  const saved = template({ id: "tpl_one", name: "发布" });
  await mount(<Templates connections={[]} />, (url, method) => {
    if (method === "GET" && url === "/api/templates") return { templates: [saved] };
    if (url === "/api/templates/tpl_one/references") return {
      template: { id: saved.id, name: saved.name },
      references: {
        projectDefaults: [{ id: "prj_1", name: "项目原文" }],
        eventSourceDefaults: [],
        eventSourceRoutingRules: [{ id: "src_1", name: "源原文", matchedRulesCount: 1 }],
        unboundPreferenceTaskCount: 2,
        boundTaskCount: 1,
      },
    };
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click("Delete template");
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Delete template");
  expect(dialog().textContent).toContain("Clears the default template on project “项目原文”.");
  expect(dialog().textContent).toContain("1 routing rule");
  expect(dialog().textContent).toContain("2 tasks that have not started");
  expect(dialog().textContent).toContain("1 task already bound");
  expect(button("Confirm deletion")).toBeDefined();
  await choose("zh-CN");
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("删除模板");
  expect(dialog().textContent).toContain("将清空项目「项目原文」的默认模板。");
  expect(dialog().textContent).toContain("共 1 条");
  expect(dialog().textContent).toContain("2 个尚未启动");
  expect(dialog().textContent).toContain("1 个已绑定快照的任务");
});

it("localizes import review, export copy, and a catalog refresh error", async () => {
  const connection = { id: "con_1", name: "本机" } as ConnectionDto;
  const portable = {
    name: "导入", description: "", maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    stages: [{ position: 0, name: "开发", kind: "agent", promptTemplate: "", defaultRejectPosition: null, allowAgentEditTask: false, autoAdvance: true, isolateWorkspace: false, rebindHints: { hadConnectionOverride: true, hadCwdOverride: true }, modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] }],
  };
  await mount(<Templates connections={[connection]} />, (url, method) => {
    if (url === "/api/templates" && method === "GET") return { templates: [] };
    if (url === "/api/templates/import/preview") return { template: portable, isolationReducedPositions: [] };
    if (url === "/api/connections/con_1/catalog") throw new Error("catalog down");
    if (url === "/api/templates/tpl_saved/export") return { format: "folio.workflow-template", schemaVersion: 1, template: portable };
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click("Import template");
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Import template");
  expect(dialog().textContent).toContain("Step 1 of 2");
  const file = dialog().querySelector("input[type=file]")!;
  const bad = new File(["{}"], "notes.txt", { type: "text/plain" });
  await act(async () => {
    Object.defineProperty(file, "files", { configurable: true, value: [bad] });
    file.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(dialog().textContent).toContain("Choose a .yaml, .yml, or .json file up to 1 MiB.");
  await choose("zh-CN");
  expect(dialog().textContent).toContain("请选择不超过 1 MiB 的 .yaml、.yml 或 .json 文件。");
  await choose("en");
  const area = dialog().querySelector("textarea")!;
  await act(async () => setValue(area, "{}"));
  await click("Review template");
  expect(text()).toContain("Step 2 of 2");
  expect(text()).toContain("The source overrode the host and directory.");
  await choose("zh-CN");
  expect(text()).toContain("源端曾覆写宿主机和目录");
  await choose("en");
  const catalog = document.querySelector<HTMLSelectElement>('[aria-label="Choose a host to load models"]')!;
  await act(async () => setValue(catalog, "con_1"));
  await click("Fetch available models");
  expect(text()).toContain("Action failed");
  await choose("zh-CN");
  expect(text()).toContain("操作失败");
  expect(text()).not.toContain("Action failed");
});

it("switches the export copy toast and the audit panel error", async () => {
  const saved = template({ id: "tpl_one", name: "发布" });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
  await mount(<Templates connections={[]} />, (url, method) => {
    if (url === "/api/templates" && method === "GET") return { templates: [saved] };
    if (url === "/api/templates/tpl_one/export") return { format: "folio.workflow-template", schemaVersion: 1, template: { name: saved.name, stages: [] } };
    if (url === "/api/templates/tpl_one/audits") throw new Error("down");
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click("Export template");
  expect(dialog().textContent).toContain("Copy JSON");
  expect(dialog().textContent).toContain("Download YAML file");
  expect(dialog().textContent).toContain("0 stages");
  await click("Copy JSON");
  const toast = document.querySelector(".feedback")!;
  expect(toast.textContent).toBe("Copied template JSON");
  await choose("zh-CN");
  expect(toast.textContent).toBe("已复制模板 JSON");
  expect(dialog().textContent).toContain("复制 JSON");
  await click("关闭");
  await click("变更记录");
  expect(text()).toContain("操作失败");
  await choose("en");
  expect(button("Change history")).toBeDefined();
  expect(text()).toContain("Action failed");
  expect(text()).not.toContain("操作失败");
});

it("shows an English audit empty state", async () => {
  await mount(<TemplateAuditPanel templateId="tpl_one" language="en" />, (url) => {
    if (url === "/api/templates/tpl_one/audits") return { audits: [] };
    throw new Error(`Unexpected ${url}`);
  });
  await click("Change history");
  expect(text()).toContain("No changes yet.");
  expect(text()).not.toContain("还没有变更记录");
});
