// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../client/src/lib/api.js";
import { Templates } from "../client/src/views/templates.js";
import { MAX_JSON_BYTES } from "../shared/dto/common.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";

const sameName: WorkflowTemplateDto = {
  id: "tpl_existing", name: "同名模板", description: "原模板说明", catalogConnectionId: null,
  maxRejects: 3, rejectLimitPrompt: "", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false, version: 0, stages: [], createdAt: "", updatedAt: "",
};
const template = {
  name: sameName.name, description: "导入的说明", maxRejects: 6, rejectLimitPrompt: "进口引导",
  archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: true,
  stages: [
    { position: 0, name: "开发", kind: "agent", promptTemplate: "原始提示词", defaultRejectPosition: null, allowAgentEditTask: true,
      autoAdvance: false, isolateWorkspace: true, rebindHints: { hadConnectionOverride: true, hadCwdOverride: true }, modelCandidates: [
        { provider: "codex/missing", modeId: null, thinkingOptionId: null },
        { provider: "codex/available", modeId: "missing-mode", thinkingOptionId: "missing-effort" },
      ] },
    { position: 1, name: "后续代理", kind: "agent", promptTemplate: "", defaultRejectPosition: 0, allowAgentEditTask: false, autoAdvance: true, isolateWorkspace: false, modelCandidates: [] },
    { position: 2, name: "绝对等候", kind: "delay", promptTemplate: "延时说明", defaultRejectPosition: 1, allowAgentEditTask: false, waitUntil: "2000-01-01T10:00:00Z" },
  ],
};

afterEach(() => vi.restoreAllMocks());

it("keeps failed and cancelled imports out of the selected template; only confirms a new template with explicit local binding", async () => {
  const calls = vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    if (path === "/api/templates" && !init) return { templates: [sameName] };
    if (path === `/api/templates/${sameName.id}/export`) return { format: "folio.workflow-template", schemaVersion: 1, template };
    if (path === "/api/templates/import/preview") {
      if (init?.body === "{") throw new ApiError(400, "bad_json", "不是合法的 JSON");
      return { template, isolationReducedPositions: [1] };
    }
    if (path === "/api/connections/con_local/catalog") return {
      providers: [{ id: "codex", modes: [{ id: "local-mode", label: "目标模式" }], models: [{ id: "available", thinkingOptions: [] }] }], workspaces: [],
    };
    if (path === "/api/templates" && init?.method === "POST") return { template: { ...sameName, id: "tpl_imported", description: template.description } };
    throw new Error(`unexpected ${path}`);
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = createRoot(host);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label)!;
  const click = async (label: string) => { expect(button(label), label).toBeDefined(); await act(async () => button(label).click()); };
  async function set(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  }
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const writes = () => calls.mock.calls.filter(([path, init]) => path === "/api/templates" && init?.method === "POST");
  try {
    await act(async () => view.render(<Templates connections={[{ id: "con_local", name: "目标宿主机" } as ConnectionDto]} />));
    await click("导出模板");
    expect(dialog().textContent).toMatch(/模板说明、阶段提示词.*超限引导.*原样导出.*不.*自动脱敏/);
    expect(button("下载 JSON 文件")).toBeDefined();
    expect(button("复制 JSON")).toBeDefined();
    await click("关闭");
    await click("新建模板");
    expect(button("导出模板")).toBeUndefined();
    await click("取消");

    await click("导入模板");
    await set(dialog().querySelector("textarea")!, "{");
    await click("核对模板");
    expect(dialog().textContent).toContain("不是合法的 JSON");
    expect(host.textContent).toContain(sameName.description);

    // Use multibyte content so character count alone cannot detect the overflow.
    const encoder = new TextEncoder();
    const stages = Array.from({ length: 18 }, (_, position) => ({ ...template.stages[0], position, promptTemplate: "" }));
    const exchange = { format: "folio.workflow-template", schemaVersion: 1, template: { ...template, stages } };
    let remaining = MAX_JSON_BYTES - encoder.encode(JSON.stringify(exchange)).byteLength;
    for (const stage of stages) {
      const chars = Math.min(20_000, Math.floor(remaining / 3));
      stage.promptTemplate = "中".repeat(chars);
      remaining -= 3 * chars;
    }
    stages.at(-1)!.promptTemplate += "x".repeat(remaining);
    const exactLimit = JSON.stringify(exchange);
    const oversized = `${exactLimit} `;
    expect(encoder.encode(oversized).byteLength).toBe(MAX_JSON_BYTES + 1);
    expect(oversized.length).toBeLessThan(MAX_JSON_BYTES);
    const textarea = dialog().querySelector("textarea")!;
    const requestCount = calls.mock.calls.length;
    await set(textarea, oversized);
    await click("核对模板");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(/超过 1 MiB.*缩短/);
    expect(textarea.value).toBe(oversized);
    expect(host.textContent).toContain(sameName.description);
    expect(calls.mock.calls).toHaveLength(requestCount);

    await set(textarea, exactLimit);
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    await click("核对模板");
    expect(calls.mock.calls.at(-1)?.[0]).toBe("/api/templates/import/preview");
    expect(calls.mock.calls.at(-1)?.[1]?.body === exactLimit).toBe(true);
    expect(dialog()).toBeNull();
    expect(host.textContent).toMatch(/已有同名模板.*不会覆盖/);
    expect(host.textContent).toMatch(/开发.*曾覆写宿主机和目录/);
    expect(host.textContent).toMatch(/后续代理.*改为跟随前序阶段/);
    expect(host.textContent).toMatch(/绝对等候.*固定时间点已过期/);
    const catalog = host.querySelector<HTMLSelectElement>('[aria-label="选择宿主机以加载模型列表"]')!;
    expect(catalog.value).toBe("");
    expect(button("确认导入并保存").disabled).toBe(true);
    expect(calls.mock.calls.some(([path]) => path.includes("/catalog"))).toBe(false);
    await click("放弃导入");
    expect(host.textContent).toContain(sameName.description);
    expect(writes()).toHaveLength(0);

    await click("导入模板");
    await set(dialog().querySelector("textarea")!, "{}");
    await click("核对模板");
    await set(host.querySelector<HTMLSelectElement>('[aria-label="选择宿主机以加载模型列表"]')!, "con_local");
    await click("拉取可用模型");
    expect(host.textContent).toContain("当前宿主机目录未找到：模型 codex/missing");
    expect(host.textContent).toContain("模式 missing-mode");
    expect(host.textContent).toContain("思考档位 missing-effort");
    expect(host.textContent).toContain("后续代理：候选池为空");
    expect(host.querySelector<HTMLSelectElement>('[aria-label="思考档位 2"]')?.value).toBe("missing-effort");
    await set(host.querySelector<HTMLSelectElement>('[aria-label="模式 2"]')!, "local-mode");
    await set(host.querySelector<HTMLSelectElement>('[aria-label="思考档位 2"]')!, "");
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(writes()).toHaveLength(0);
    await click("确认导入并保存");
    expect(writes()).toHaveLength(1);
    const saved = JSON.parse(String(writes()[0]![1]?.body));
    expect(saved).toMatchObject({ catalogConnectionId: "con_local", stages: [
      { connectionId: null, cwd: null, modelCandidates: [{ provider: "codex/missing" }, { provider: "codex/available", modeId: "local-mode", thinkingOptionId: null }] },
      { defaultRejectPosition: 0 }, { defaultRejectPosition: 1, promptTemplate: "延时说明", waitUntil: "2000-01-01T10:00:00Z" },
    ] });
    expect(host.textContent).toContain(template.description);
  } finally {
    await act(async () => view.unmount());
    host.remove();
  }
});
