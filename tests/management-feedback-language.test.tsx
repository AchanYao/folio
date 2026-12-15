// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Events } from "../client/src/views/events.js";
import { Schedules } from "../client/src/views/schedules.js";
import { Templates } from "../client/src/views/templates.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { EventSourceDto } from "../shared/dto/events.js";
import type { ScheduleDetailDto } from "../shared/dto/schedules.js";

let root: Root | undefined;

async function mount(view: ReactNode, respond: (url: string, method: string) => unknown) {
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => Response.json(respond(url, init?.method ?? "GET")));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(
    <LanguageProvider><LanguageSelect />{view}<Feedback /></LanguageProvider>,
  ));
  return host;
}

async function click(container: ParentNode, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function submit(container: ParentNode) {
  const form = container.querySelector("form")!;
  expect(form).not.toBeNull();
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

async function assertToast(host: HTMLElement, en: string, zh: string) {
  const toast = host.querySelector(".feedback")!;
  const shown = toast.firstElementChild;
  const picker = host.querySelector(".language-select") as HTMLSelectElement;
  expect.soft(toast.textContent).toBe(en);
  for (const [language, copy] of [["zh-CN", zh], ["en", en]] as const) {
    await act(async () => {
      picker.value = language;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.documentElement.lang).toBe(language);
    expect.soft(toast.textContent).toBe(copy);
    expect(toast.firstElementChild).toBe(shown);
  }
}

function englishPortal(host: HTMLElement, title: string) {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(host.contains(dialog)).toBe(false);
  expect(dialog.querySelector(".dialog-title")?.textContent).toBe(title);
  expect(dialog.getAttribute("lang")).toBeNull();
  expect(document.documentElement.lang).toBe("en");
  return dialog;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("translates the template page, delete dialog, and toasts in place", async () => {
  const template = { id: "tpl_fixture", name: "模板原文", description: "", stages: [], maxRejects: 3, rejectLimitPrompt: "" };
  let templates: typeof template[] = [];
  vi.stubGlobal("confirm", () => true);
  const host = await mount(<Templates connections={[]} />, (url, method) => {
    if (method === "GET" && url === "/api/templates") return { templates };
    if (method === "GET" && url === "/api/templates/tpl_fixture/references") {
      return { template: { id: template.id, name: template.name }, references: { projectDefaults: [], eventSourceDefaults: [], eventSourceRoutingRules: [], unboundPreferenceTaskCount: 0, boundTaskCount: 0 } };
    }
    if (method === "DELETE") { templates = []; return { ok: true }; }
    if (url.includes("/task-migration/preview")) return { migration: { templateId: template.id, counts: { candidates: 0, migrated: 0, partial: 0, upToDate: 0, skipped: 0 }, results: [] } };
    if (method === "POST" || method === "PATCH") { templates = [template]; return { template }; }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  expect(host.querySelector("h2")?.textContent).toBe("Workflow templates");
  await click(host, "Generate the standard 5-stage workflow");
  await assertToast(host, "Standard development template is ready", "标准研发模板已就绪");
  await click(host, "New template");
  await act(async () => {
    const [name, stageName] = Array.from(host.querySelectorAll<HTMLInputElement>("form input[required]"));
    for (const [input, text] of [[name!, "模板原文"], [stageName!, "人工复核"]] as const) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const kind = Array.from(host.querySelectorAll<HTMLSelectElement>("form select")).find((select) => Array.from(select.options).some((option) => option.value === "human_only"))!;
    kind.value = "human_only";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await submit(host);
  await assertToast(host, "Template created", "模板已创建");
  await click(host, "Edit template");
  await submit(host);
  await assertToast(host, "Template saved", "模板已保存");
  await click(host, "Edit template");
  await click(host, "Delete template");
  const dialog = englishPortal(host, "Delete template");
  expect(dialog.textContent).toContain("This deletes template “模板原文”");
  expect(dialog.textContent).toContain("No project, event source, or task references this template.");
  const picker = host.querySelector(".language-select") as HTMLSelectElement;
  await act(async () => {
    picker.value = "zh-CN";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(dialog.querySelector(".dialog-title")?.textContent).toBe("删除模板");
  expect(dialog.textContent).toContain("将删除模板「模板原文」");
  expect(host.querySelector("h2")?.textContent).toBe("流程模板");
  await act(async () => {
    picker.value = "en";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(dialog.querySelector(".dialog-title")?.textContent).toBe("Delete template");
  const confirm = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === "Confirm deletion");
  expect(confirm, "Confirm deletion").toBeDefined();
  await act(async () => confirm!.click());
  await assertToast(host, "Template deleted", "模板已删除");
  expect(host.querySelector("h2")?.textContent).toBe("Workflow templates");
});

it("localizes event toasts, preserves the result, and annotates the secret portal", async () => {
  const source: EventSourceDto = {
    id: "src_fixture", name: "事件原文", sourceType: "generic", enabled: true, hasWebhookSecret: true,
    defaultProjectId: null, defaultTemplateId: null, autoStart: false, routingRules: [], createdAt: "", updatedAt: "",
  };
  let sources = [source];
  vi.stubGlobal("confirm", () => true);
  const host = await mount(<Events projects={[]} onOpenTask={() => {}} />, (url, method) => {
    if (url === "/api/event-sources") return { sources };
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [] };
    if (url === "/api/events/ingest") return { status: "original-result 原文", task: { id: "tsk_fixture" } };
    if (url === `/api/event-sources/${source.id}`) {
      if (method === "DELETE") { sources = []; return { ok: true }; }
      return { source };
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click(host, "Edit event source");
  await submit(host);
  await assertToast(host, "Event source saved", "事件源已保存");
  await click(host, "Edit event source");
  await click(host, "Regenerate secret");
  const secret = englishPortal(host, "Webhook secret is shown only once");
  expect(secret.textContent).toContain("Copy the secret now");
  expect(secret.textContent).toContain("Webhook URL: ");
  await act(async () => {
    const picker = host.querySelector(".language-select") as HTMLSelectElement;
    picker.value = "zh-CN";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(secret.querySelector(".dialog-title")?.textContent).toBe("Webhook 密钥只显示这一次");
  expect(secret.textContent).toContain("Webhook 地址：");
  expect(secret.getAttribute("lang")).toBeNull();
  await act(async () => {
    const picker = host.querySelector(".language-select") as HTMLSelectElement;
    picker.value = "en";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(secret.querySelector(".dialog-title")?.textContent).toBe("Webhook secret is shown only once");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await click(host, "Delete");
  await assertToast(host, "Event source deleted", "事件源已删除");
  await click(host, "Simulate a delivery");
  host.querySelector<HTMLSelectElement>('select[name="sourceTypeMode"]')!.value = "generic";
  await submit(host);
  await assertToast(host, "Delivery result: original-result 原文 · Task tsk_fixture", "投递结果：original-result 原文 · 任务 tsk_fixture");
  expect(host.querySelector("h2")?.textContent).toBe("External events");
});

it("localizes schedule toasts and annotates the editor and confirmation portals", async () => {
  const connection = { id: "host", name: "宿主机原文", connection: "connected", freshness: "live" } as ConnectionDto;
  const schedule: ScheduleDetailDto = {
    id: "schedule", connectionId: connection.id, connectionName: connection.name, name: "定时原文", prompt: "原文",
    promptRedacted: false, cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
    target: { type: "agent", agentId: "agent" }, status: "active", createdAt: "", updatedAt: "",
    nextRunAt: null, lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: null, runs: [],
  };
  let deleted = false;
  const base = "/api/connections/host/schedules/schedule";
  const host = await mount(<Schedules connections={[connection]} />, (url, method) => {
    if (url === "/api/schedules") return { hosts: [{ connectionId: connection.id, connectionName: connection.name, online: true, schedules: deleted ? [] : [schedule] }] };
    if (url === `${base}/logs`) return { runs: [] };
    if (url === "/api/connections/host/catalog") return { providers: [], projects: [] };
    if (url === `${base}/pause`) { schedule.status = "paused"; return { ok: true }; }
    if (url === `${base}/resume`) { schedule.status = "active"; return { ok: true }; }
    if (url === `${base}/run-once`) return { ok: true };
    if (url === base) {
      if (method === "DELETE") { deleted = true; return { ok: true }; }
      return { schedule };
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-schedule-id]")!.click());
  await click(host, "Pause");
  await assertToast(host, "Schedule paused.", "已暂停。");
  await click(host, "Resume");
  await assertToast(host, "Schedule resumed.", "已恢复。");
  await click(host, "Edit");
  const editor = englishPortal(host, "Edit schedule");
  expect(editor.textContent).toContain("Changes are written directly to that Paseo host. Folio MCP is not injected.");
  await act(async () => {
    const picker = host.querySelector(".language-select") as HTMLSelectElement;
    picker.value = "zh-CN";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(editor.querySelector(".dialog-title")?.textContent).toBe("编辑定时任务");
  expect(editor.getAttribute("lang")).toBeNull();
  await act(async () => {
    const picker = host.querySelector(".language-select") as HTMLSelectElement;
    picker.value = "en";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await submit(editor);
  await assertToast(host, "Schedule saved", "定时任务已保存");
  await click(host, "Run now");
  await click(englishPortal(host, "Run now"), "Confirm run");
  await assertToast(host, "Run triggered.", "已触发立即运行。");
  await click(host, "Delete");
  await click(englishPortal(host, "Delete schedule"), "Confirm deletion");
  await assertToast(host, "Schedule deleted.", "已删除。");
  expect(host.querySelector("h2")?.textContent).toBe("Schedules");
});
