// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { api } from "../client/src/lib/api.js";
import { formatWhen } from "../client/src/lib/format.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Events } from "../client/src/views/events.js";
import type { EventSourceDto, ExternalEventDto } from "../shared/dto/events.js";
import type { ProjectDto } from "../shared/dto/task.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";

let root: Root | undefined;

async function mount(view: ReactNode, respond: (url: string, method: string, body: string | undefined) => unknown) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const result = respond(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
    return result instanceof Response ? result : Response.json(result);
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />{view}<Feedback /></LanguageProvider>));
  return host;
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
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

function field(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll(".field")].find((node) => node.querySelector(".field-label")?.textContent === label);
}

const text = () => document.body.textContent ?? "";
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const now = "2020-06-15T08:30:00.000Z";

function source(patch: Partial<EventSourceDto> & Pick<EventSourceDto, "id" | "name">): EventSourceDto {
  return {
    sourceType: "github", enabled: true, hasWebhookSecret: true, defaultProjectId: null, defaultTemplateId: null,
    autoStart: false, routingRules: [], createdAt: now, updatedAt: now, ...patch,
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

it("renders an empty event page in English and switches the copy in place", async () => {
  await mount(<Events projects={[]} onOpenTask={() => {}} />, (url) => {
    if (url === "/api/event-sources") return { sources: [] };
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [] };
    throw new Error(`Unexpected ${url}`);
  });
  expect(document.querySelector("h2")?.textContent).toBe("External events");
  expect(button("New event source")).toBeDefined();
  expect(text()).toContain("No event sources yet.");
  expect(text()).toContain("Create an event source to see its delivery URL and routing here.");
  expect(text()).toContain("Inbound audit log");
  expect(text()).toContain("No inbound events yet.");
  expect(text()).toContain("Simulate a delivery");
  expect(text()).not.toMatch(/外部事件|还没有事件源|还没有入站事件/);
  await choose("zh-CN");
  expect(document.querySelector("h2")?.textContent).toBe("外部事件");
  expect(button("新建事件源")).toBeDefined();
  expect(text()).toContain("还没有事件源。");
  expect(text()).toContain("新建事件源后，可在这里查看投递地址和路由设置。");
  expect(text()).toContain("入站审计日志");
  expect(text()).toContain("还没有入站事件。");
  expect(text()).toContain("手动模拟投递");
  expect(text()).not.toContain("No event sources yet.");
  await choose("en");
  expect(document.querySelector("h2")?.textContent).toBe("External events");
});

it("renders source list, detail, rule counts, delete confirmation, and the one-time secret in both languages", async () => {
  const sources = [
    source({ id: "src_one", name: "Build", routingRules: [{ action: "create_or_update", match: { eventTypes: ["push"] } }] }),
    source({
      id: "src_two", name: "Alerts", enabled: false, hasWebhookSecret: false, autoStart: true,
      routingRules: [{ action: "ignore" }, { action: "comment_only", match: { titleContains: "outage" } }],
    }),
    source({ id: "src_zero", name: "Quiet", hasWebhookSecret: false, routingRules: [] }),
  ];
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await mount(<Events projects={[]} onOpenTask={() => {}} />, (url) => {
    if (url === "/api/event-sources") return { sources };
    if (url.startsWith("/api/event-sources/")) return { source: sources[0] };
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [] };
    throw new Error(`Unexpected ${url}`);
  });
  const row = (name: string) => [...document.querySelectorAll("button.row-link")].find((node) => node.textContent?.includes(name));
  expect(text()).toContain("Build");
  expect(text()).toContain("github · Secret set");
  expect(text()).toContain("Alerts");
  expect(text()).toContain("github · No secret");
  expect(text()).toContain("Enabled");
  expect(text()).toContain("Disabled");
  expect(text()).toContain("1 rule");
  expect(text()).toContain("Source type");
  expect(text()).toContain("Receiving");
  expect(text()).toContain("Auto-start");
  expect(text()).toContain("Off");
  await click(row("Alerts") as HTMLButtonElement);
  expect(text()).toContain("2 rules");
  expect(text()).toContain("On");
  await click(row("Quiet") as HTMLButtonElement);
  expect(text()).toContain("0 rules");
  await choose("zh-CN");
  expect(text()).toContain("github · 无密钥");
  expect(text()).toContain("0 条");
  expect(text()).toContain("停用");
  expect(text()).toContain("关闭");
  expect(text()).not.toContain("0 rules");
  await click(row("Alerts") as HTMLButtonElement);
  expect(text()).toContain("2 条");
  expect(text()).toContain("开启");
  await click(row("Build") as HTMLButtonElement);
  expect(text()).toContain("github · 已设密钥");
  expect(text()).toContain("1 条");
  expect(text()).toContain("启用");
  expect(text()).toContain("关闭");
  await choose("en");
  await click(button("Edit event source"));
  expect(button("Save event source")).toBeDefined();
  expect(button("Regenerate secret")).toBeDefined();
  expect(document.querySelector(".stage-box legend")?.textContent).toBe("create_or_update");
  expect(text()).toContain("push");
  expect(document.querySelector('[aria-label="Remove push from Event types"]')).not.toBeNull();
  await choose("zh-CN");
  expect(button("保存事件源")).toBeDefined();
  expect(button("重新生成密钥")).toBeDefined();
  expect(document.querySelector(".stage-box legend")?.textContent).toBe("create_or_update");
  expect(document.querySelector('[aria-label="删除事件类型 push"]')).not.toBeNull();
  expect(text()).toContain("需至少填写一条条件；多值项请逐条添加（含逗号的内容不会被自动拆分）。");
  await choose("en");
  await click(button("Regenerate secret"));
  expect(dialog().getAttribute("lang")).toBeNull();
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Webhook secret is shown only once");
  expect(dialog().textContent).toContain("Copy the secret now and configure it on the external system.");
  expect(dialog().textContent).toContain("Webhook URL: ");
  expect(dialog().textContent).toContain("Webhook secret: ");
  const revealed = dialog().querySelector(".secret")?.textContent?.match(/whs_[0-9a-f]+/)?.[0] ?? "";
  expect(revealed).toMatch(/^whs_[0-9a-f]+$/);
  await choose("zh-CN");
  expect(dialog().getAttribute("lang")).toBeNull();
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Webhook 密钥只显示这一次");
  expect(dialog().textContent).toContain("请现在复制密钥并配置到外部系统。关闭后密钥不再回显，Webhook 地址可随时在事件源详情查看。");
  expect(dialog().textContent).toContain(`Webhook 地址：${window.location.origin}/api/hooks/events/src_one`);
  expect(dialog().textContent).toContain("Webhook 密钥：");
  expect(dialog().textContent).toContain(revealed);
  await choose("en");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(text()).not.toContain(revealed);
  await click(button("Delete"));
  expect(confirm).toHaveBeenCalledWith('Delete event source "Build"? The webhook URL will stop working. This cannot be undone.');
  await choose("zh-CN");
  await click(button("删除"));
  expect(confirm).toHaveBeenCalledWith("确定删除事件源「Build」吗？删除后该 Webhook 地址将失效，无法撤销。");
});

it("switches the editor, catch-all help, token list, and payload errors without resubmitting", async () => {
  const created: unknown[] = [];
  await mount(<Events projects={[{ id: "prj_1", name: "Alpha", isDefault: true } as ProjectDto]} onOpenTask={() => {}} />, (url, method, body) => {
    if (url === "/api/event-sources" && method === "POST") {
      created.push(JSON.parse(body ?? ""));
      return { source: source({ id: "src_new", name: "Billing", sourceType: "billing" }), webhookSecret: "whs_created" };
    }
    if (url === "/api/event-sources") return { sources: [] };
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [{ id: "tpl_1", name: "Review" } as WorkflowTemplateDto] };
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click(button("New event source"));
  expect(field("Name")).toBeDefined();
  expect(field("Type")).toBeDefined();
  expect(field("Default project")).toBeDefined();
  expect(field("Default template")).toBeDefined();
  expect(text()).toContain("None");
  expect(text()).toContain("Start the workflow when a rule matches");
  const type = field("Type")!.querySelector("select")!;
  expect([...type.options].map((option) => option.textContent)).toEqual(["generic", "github", "jira", "chat_digest", "ticket", "Custom"]);
  await choose("zh-CN");
  expect(field("名称")).toBeDefined();
  expect(field("类型")).toBeDefined();
  expect(text()).toContain("不设");
  expect(text()).toContain("默认模板");
  expect(text()).toContain("命中后自动启动流程");
  expect([...field("类型")!.querySelector("select")!.options].map((option) => option.value)).toEqual(["generic", "github", "jira", "chat_digest", "ticket", "custom"]);
  await choose("en");
  setValue(type, "custom");
  expect(field("Custom type")).toBeDefined();
  await choose("zh-CN");
  expect(field("自定义类型")).toBeDefined();
  await choose("en");
  setValue(field("Custom type")!.querySelector("input")!, "billing");
  await click(button("Add rule"));
  expect(document.querySelector(".stage-box legend")?.textContent).toBe("create_or_update");
  expect(text()).toContain("Add at least one condition. Enter multi-value items one at a time; text that contains a comma is not split.");
  expect([...field("Action")!.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Create or update", "Comment only", "Ignore"]);
  const name = field("Name")!.querySelector("input")!;
  setValue(name, "Billing");
  await submit();
  const unmatched = document.querySelector(".note.bad")!;
  expect(unmatched.textContent).toBe("No match conditions. Add at least one, or select Match everything (catch-all).");
  expect(created).toEqual([]);
  await choose("zh-CN");
  expect(document.querySelector(".note.bad")).toBe(unmatched);
  expect(unmatched.textContent).toBe("未填写匹配条件。请至少添加一条条件，或勾选「无条件兜底匹配（Catch-all）」。");
  await choose("en");
  const catchAll = document.querySelector<HTMLInputElement>(".stage-box input[type=checkbox]")!;
  await act(async () => catchAll.click());
  expect(text()).toContain("Matches every inbound event and ignores the conditions below.");
  await choose("zh-CN");
  expect(text()).toContain("匹配所有入站事件，忽略下方条件。");
  expect(text()).toContain("无条件兜底匹配（Catch-all）");
  await choose("en");
  await act(async () => catchAll.click());
  const token = document.querySelector<HTMLInputElement>('[aria-label="New value for Event types"]')!;
  setValue(token, "bug,fix");
  await click(button("Add", token.parentElement!));
  expect(document.querySelector('[aria-label="Remove bug,fix from Event types"]')).not.toBeNull();
  await choose("zh-CN");
  expect(document.querySelector('[aria-label="删除事件类型 bug,fix"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="事件类型新值"]')).not.toBeNull();
  await choose("en");
  const payload = field("Payload equals")!;
  await click(button("Add", payload));
  const value = payload.querySelector<HTMLInputElement>('[aria-label="Payload value 1"]')!;
  setValue(value, "alpha");
  await submit();
  const missingKey = document.querySelector(".note.bad")!;
  expect(missingKey.textContent).toBe("A payload condition needs a key.");
  await choose("zh-CN");
  expect(document.querySelector(".note.bad")).toBe(missingKey);
  expect(missingKey.textContent).toBe("payload 条件要有键。");
  await choose("en");
  setValue(payload.querySelector<HTMLInputElement>('[aria-label="Payload key 1"]')!, "team");
  await click(button("Add", payload));
  setValue(payload.querySelector<HTMLInputElement>('[aria-label="Payload key 2"]')!, "team");
  await submit();
  const duplicate = document.querySelector(".note.bad")!;
  expect(duplicate.textContent).toBe('Payload key "team" is duplicated.');
  await choose("zh-CN");
  expect(duplicate.textContent).toBe("payload 键「team」重复。");
  await choose("en");
  const removes = [...payload.querySelectorAll("button")].filter((node) => node.getAttribute("aria-label") === "Remove payload team");
  await click(removes[1]);
  setValue(payload.querySelector<HTMLSelectElement>('[aria-label="Payload type 1"]')!, "number");
  setValue(payload.querySelector<HTMLInputElement>('[aria-label="Payload value 1"]')!, "abc");
  await submit();
  const badNumber = document.querySelector(".note.bad")!;
  expect(badNumber.textContent).toBe('Payload value "team" is not a valid number.');
  await choose("zh-CN");
  expect(badNumber.textContent).toBe("payload「team」不是合法数字。");
  expect([...payload.querySelector("select")!.options].map((option) => option.textContent)).toEqual(["文本", "数字", "布尔"]);
  await choose("en");
  expect([...payload.querySelector("select")!.options].map((option) => option.textContent)).toEqual(["Text", "Number", "Boolean"]);
  await act(async () => document.querySelector<HTMLInputElement>(".stage-box input[type=checkbox]")!.click());
  await submit();
  expect(created).toEqual([{
    name: "Billing", sourceType: "billing", enabled: true, defaultProjectId: null, defaultTemplateId: null, autoStart: false,
    routingRules: [{ action: "create_or_update" }],
  }]);
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Webhook secret is shown only once");
  expect(dialog().textContent).toContain("Webhook secret: whs_created");
});

it("switches simulated delivery validation, keeps the server summary, and preserves a monolingual error", async () => {
  const calls: string[] = [];
  let ingestBody: Record<string, unknown> | undefined;
  let failure: "translated" | "raw" | null = null;
  const saved = source({ id: "src_live", name: "Live" });
  await mount(<Events projects={[]} onOpenTask={() => {}} />, (url, method, body) => {
    calls.push(`${method} ${url}`);
    if (url === "/api/event-sources") return { sources: [saved] };
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [] };
    if (url === "/api/events/dry-run") {
      return {
        summaryText: "Would create a task. Would not start the workflow automatically.",
        summaryTextByLanguage: {
          "zh-CN": "会新建任务。不会自动启动流程。",
          en: "Would create a task. Would not start the workflow automatically.",
        },
      };
    }
    if (url === "/api/events/ingest") {
      ingestBody = JSON.parse(body ?? "");
      if (failure === "translated") {
        return Response.json({ error: { code: "rejected", message: "fallback", translations: { "zh-CN": { message: "中文接口错误" }, en: { message: "English API error" } } } }, { status: 400 });
      }
      if (failure === "raw") return Response.json({ error: { message: "raw only 原文" } }, { status: 400 });
      return { status: "applied", task: { id: "tsk_new" } };
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click(button("Simulate a delivery"));
  const form = document.querySelector("form")!;
  expect(form.querySelector('[name="externalKey"]')?.getAttribute("placeholder")).toBe("jira:PROJ-1");
  expect(form.querySelector('[name="labels"]')?.getAttribute("placeholder")).toBe("folio, bug");
  expect(form.querySelector('[name="payload"]')?.getAttribute("placeholder")).toBe('{"department":"Alpha"}');
  expect(field("Delivery ID (optional)", form)?.querySelector("input")?.getAttribute("placeholder")).toBe("Used to check replay deduplication");
  expect(text()).toContain("Don't bind an event source");
  expect(text()).toContain("Inherit the event source type");
  expect(text()).toContain("Custom type (only when Custom is selected)");
  expect(button("Deliver")).toBeDefined();
  expect(button("Dry run")).toBeDefined();
  await submit(form);
  const needsType = form.querySelector(".note.bad")!;
  expect(needsType.textContent).toBe("Choose a source type when no event source is bound. Inherit is not allowed.");
  await choose("zh-CN");
  expect(form.querySelector(".note.bad")).toBe(needsType);
  expect(needsType.textContent).toBe("不绑定事件源时要指定来源类型，不能继承。");
  expect(field("投递号（选填）", form)?.querySelector("input")?.getAttribute("placeholder")).toBe("用来验证重放去重");
  await choose("en");
  setValue(form.querySelector<HTMLSelectElement>('[name="sourceTypeMode"]')!, "custom");
  await submit(form);
  const custom = form.querySelector(".note.bad")!;
  expect(custom.textContent).toBe("Custom source type cannot be empty.");
  await choose("zh-CN");
  expect(custom.textContent).toBe("自定义来源类型不能为空。");
  await choose("en");
  setValue(form.querySelector<HTMLSelectElement>('[name="sourceTypeMode"]')!, "generic");
  setValue(form.querySelector<HTMLTextAreaElement>('[name="payload"]')!, "{");
  await submit(form);
  const badJson = form.querySelector(".note.bad")!;
  expect(badJson.textContent).toBe("Extra payload is not valid JSON.");
  await choose("zh-CN");
  expect(badJson.textContent).toBe("附加 payload 不是合法 JSON。");
  await choose("en");
  setValue(form.querySelector<HTMLTextAreaElement>('[name="payload"]')!, "[]");
  await submit(form);
  expect(form.querySelector(".note.bad")?.textContent).toBe("Extra payload must be a JSON object.");
  await choose("zh-CN");
  expect(form.querySelector(".note.bad")?.textContent).toBe("附加 payload 必须是 JSON 对象。");
  await choose("en");
  setValue(form.querySelector<HTMLInputElement>('[name="externalKey"]')!, "jira:PROJ-1");
  setValue(form.querySelector<HTMLInputElement>('[name="title"]')!, "Login");
  setValue(form.querySelector<HTMLInputElement>('[name="labels"]')!, "a，b、c");
  setValue(form.querySelector<HTMLTextAreaElement>('[name="payload"]')!, '{"department":"Alpha"}');
  const beforeDry = calls.length;
  await act(async () => form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button("Dry run", form)! })));
  expect(calls.slice(beforeDry).some((call) => call.startsWith("POST /api/events/dry-run"))).toBe(true);
  expect(calls.some((call) => call.startsWith("POST /api/events/ingest"))).toBe(false);
  const summary = form.querySelector('[role="status"]')!;
  expect(summary.textContent).toContain("Would create a task. Would not start the workflow automatically.");
  expect(summary.textContent).toContain("The dry run created no task, comment, link, or event, and started no agent.");
  expect(summary.textContent).not.toContain("会新建任务");
  await choose("zh-CN");
  expect(form.querySelector('[role="status"]')).toBe(summary);
  expect(summary.textContent).toContain("会新建任务。不会自动启动流程。");
  expect(summary.textContent).toContain("试运行没有创建任务、评论、链接或事件，也没有启动代理。");
  expect(summary.textContent).not.toContain("The dry run created no task");
  expect(calls.slice(beforeDry).filter((call) => call.startsWith("POST /api/events/dry-run"))).toHaveLength(1);
  await choose("en");
  await act(async () => form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button("Deliver", form)! })));
  expect(ingestBody).toMatchObject({ sourceType: "generic", labels: ["a", "b", "c"], externalKey: "jira:PROJ-1", payload: { department: "Alpha" } });
  const toast = document.querySelector(".feedback")!;
  expect(toast.textContent).toBe("Delivery result: applied · Task tsk_new");
  await choose("zh-CN");
  expect(toast.textContent).toBe("投递结果：applied · 任务 tsk_new");
  await choose("en");
  await click(button("Simulate a delivery"));
  const again = document.querySelector("form")!;
  setValue(again.querySelector<HTMLSelectElement>('[name="sourceTypeMode"]')!, "generic");
  setValue(again.querySelector<HTMLInputElement>('[name="externalKey"]')!, "jira:PROJ-1");
  setValue(again.querySelector<HTMLInputElement>('[name="title"]')!, "Login");
  failure = "translated";
  const mark = calls.length;
  await submit(again);
  const apiError = again.querySelector(".note.bad")!;
  expect(apiError.textContent).toBe("English API error");
  await choose("zh-CN");
  expect(again.querySelector(".note.bad")).toBe(apiError);
  expect(apiError.textContent).toBe("中文接口错误");
  expect(calls.slice(mark).filter((call) => call.startsWith("POST"))).toHaveLength(1);
  await choose("en");
  failure = "raw";
  await submit(again);
  const raw = again.querySelector(".note.bad")!;
  expect(raw.textContent).toBe("raw only 原文");
  await choose("zh-CN");
  expect(raw.textContent).toBe("raw only 原文");
  await choose("en");
  expect(raw.textContent).toBe("raw only 原文");
});

it("renders the audit log in English, keeps server text, and switches the time format", async () => {
  const open = vi.fn();
  const event: ExternalEventDto = {
    id: "evt_1", sourceId: "src_one", sourceType: "github", externalKey: "jira:PROJ-1", deliveryId: null,
    eventType: "issue", title: "原文标题", body: "", externalUrl: "", author: "", labels: [], taskId: "tsk_audit",
    status: "processed", startStatus: "queued", error: "服务端错误原文",
    runSummary: {
      outcome: "created_task", matchedRuleIndex: 0, matchedRuleAction: "create_or_update",
      created: { taskId: "tsk_audit" }, updated: {}, notifications: [], summaryText: "运行摘要原文",
    },
    createdAt: now,
  };
  await mount(<Events projects={[]} onOpenTask={open} />, (url) => {
    if (url === "/api/event-sources") return { sources: [] };
    if (url === "/api/events?limit=50") return { events: [event] };
    if (url === "/api/templates") return { templates: [] };
    throw new Error(`Unexpected ${url}`);
  });
  const headers = () => [...document.querySelectorAll("table.event-log th")].map((cell) => cell.textContent);
  expect(headers()).toEqual(["Time", "Source", "External key", "Type", "Title", "Outcome", "Start", "Error", "Run summary", "Task"]);
  const cells = () => [...document.querySelectorAll("table.event-log tbody td")].map((cell) => cell.textContent);
  expect(cells()[0]).toBe(formatWhen(now, "en"));
  expect(cells().slice(1)).toEqual(["github", "jira:PROJ-1", "issue", "原文标题", "processed", "queued", "服务端错误原文", "运行摘要原文", "tsk_audit"]);
  await click(button("tsk_audit"));
  expect(open).toHaveBeenCalledExactlyOnceWith("tsk_audit");
  await choose("zh-CN");
  expect(headers()).toEqual(["时间", "来源", "外部键", "类型", "标题", "处理", "启动", "错误", "运行摘要", "任务"]);
  expect(cells()[0]).toBe(formatWhen(now, "zh-CN"));
  expect(cells()[0]).not.toBe(formatWhen(now, "en"));
  expect(cells().slice(1)).toEqual(["github", "jira:PROJ-1", "issue", "原文标题", "processed", "queued", "服务端错误原文", "运行摘要原文", "tsk_audit"]);
});
