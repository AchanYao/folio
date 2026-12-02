// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { FilesPanel } from "../client/src/views/detail/files.js";
import { LinksPanel } from "../client/src/views/detail/links.js";
import { TASK_STATUSES, type AttachmentDto } from "../shared/types.js";

let root: Root | undefined;

async function mount(languages: string[]) {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => url === "/api/meta"
    ? Response.json({ demo: true, dataDirName: "demo" })
    : Response.json({}, { status: 401 })));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return host;
}

async function choose(host: HTMLElement, language: string) {
  const selector = host.querySelector("select")!;
  expect([...selector.options].map((option) => option.text)).toEqual(["简体中文", "English"]);
  await act(async () => {
    selector.value = language;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.documentElement.lang).toBe(language);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("matches browser preferences in order; switching and returning preserve the login draft and make no writes", async () => {
  const host = await mount(["fr-FR", "zh-TW", "en-US"]);
  expect(host.textContent).toContain("进入 Folio");
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "草稿 Draft 下書き");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(host, "en");
  expect(host.textContent).toContain("Local passphrase");
  expect(host.textContent).toContain("Enter Folio");
  expect(input.value).toBe("草稿 Draft 下書き");
  await choose(host, "zh-CN");
  expect(host.textContent).toContain("本机口令");
  expect(host.textContent).not.toContain("Enter Folio");
  expect(input.value).toBe("草稿 Draft 下書き");
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  await act(async () => root!.unmount());
  expect((await mount(["en-US"])).textContent).toContain("进入 Folio");
});

it("defaults unsupported browsers to English and can switch when storage throws", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  const host = await mount(["de", "ja"]);
  expect(host.textContent).toContain("Enter Folio");
  await choose(host, "zh-CN");
  expect(host.textContent).toContain("进入 Folio");
});

it("ignores an unsupported saved value and uses navigator.language if languages is empty", async () => {
  localStorage.setItem("folio.interface-language", "zh-TW");
  vi.spyOn(navigator, "language", "get").mockReturnValue("en-GB");
  const host = await mount([]);
  expect(host.textContent).toContain("Enter Folio");
  expect(localStorage.getItem("folio.interface-language")).toBe("zh-TW");
});

it.each([
  ["zh-CN", "新建项目", "编辑", "新建任务", "0 表示不限制", "请输入 0 到 100 之间的整数。", "没有人工门禁时，最后一段交付后直接完成。"],
  ["en", "New project", "Edit", "New task", "0 means unlimited", "Enter a whole number from 0 to 100.", "Without a human gate, final delivery completes the task."],
])("keeps project and task instructions next to the relevant controls (%s)", async (language, newProject, edit, newTask, concurrencyHint, numberError, taskHint) => {
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const project = { id: "pro_a", name: "Project A", summary: "", defaultTemplateId: null, maxConcurrency: 0,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) };
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/projects") return Response.json({ projects: [project] });
    if (url === "/api/templates") return Response.json({ templates: [{ id: "tpl_a", name: "Template A", stages: [] }] });
    return Response.json({ [url.split(/[/?]/)[2]]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  async function open(label: string, area: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>(`${area} button`)].find((item) => item.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
    expect(dialog()).not.toBeNull();
  }
  for (const [label, area] of [[newProject, ".topbar"], [edit, "#overview-projects"]]) {
    await open(label, area);
    expect(dialog().hasAttribute("aria-describedby")).toBe(false);
    const concurrency = dialog().querySelector<HTMLInputElement>('input[name="maxConcurrency"]')!;
    expect(concurrency.nextElementSibling?.textContent).toBe(concurrencyHint);
    expect(document.getElementById(concurrency.getAttribute("aria-describedby") ?? "")?.textContent).toBe(concurrencyHint);
    await act(async () => {
      concurrency.value = "101";
      expect(concurrency.checkValidity()).toBe(false);
    });
    const descriptions = concurrency.getAttribute("aria-describedby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent);
    expect(descriptions).toEqual(expect.arrayContaining([concurrencyHint, numberError]));
    expect(concurrency.getAttribute("aria-invalid")).toBe("true");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
  }

  await open(newTask, ".topbar");
  const start = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const template = [...dialog().querySelectorAll<HTMLSelectElement>("form select")].find((item) => [...item.options].some((option) => option.value === "tpl_a"))!;
  for (const value of ["", "tpl_a", ""]) {
    await act(async () => {
      template.value = value;
      template.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog().hasAttribute("aria-describedby")).toBe(false);
    expect(start.disabled).toBe(!value);
    if (value) expect(start.closest("label")?.nextElementSibling?.textContent).toBe(taskHint);
    else expect(dialog().textContent).not.toContain(taskHint);
  }
  expect(fetch.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});

it("localizes task comments, links and attachment errors without changing draft or file names", async () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const attachment: AttachmentDto = {
    id: "att_image", taskId: "tsk_preview", stageRunId: null, filename: "图片 · Original.png", mimeType: "image/png",
    sizeBytes: 120, sha256: "", storageBackend: "local", uploadedByType: "human", uploadedByName: "Owner", createdAt: "2026-01-01T00:00:00.000Z",
  };
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/tasks") return Response.json({ tasks: [] });
    throw new TypeError("Network unavailable");
  });
  vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
    this.dispatchEvent(new ProgressEvent("error"));
  });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider>
    <LanguageSelect />
    <ActivityPanel taskId={attachment.taskId} comments={[]} activity={[]} onChanged={() => {}} />
    <LinksPanel taskId={attachment.taskId} links={[]} stages={[]} onOpen={() => {}} onChanged={async () => {}} />
    <FilesPanel taskId={attachment.taskId} attachments={[attachment]} artifacts={[]} onChanged={() => {}} />
  </LanguageProvider>));
  const comment = host.querySelector("textarea")!;
  expect(comment.placeholder).toBe("记录补充说明、结论或给后续阶段与验收人的备注");
  expect(host.textContent).toContain("还没有关联任务。");
  expect([...host.querySelectorAll('button[type="submit"]')].map((node) => node.textContent)).toContain("添加外链");
  expect(host.querySelector(".note.bad")?.textContent).toBe("图片加载失败，可重试。");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(comment, "原文 Draft 下書き");
    comment.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(host, "en");
  expect(comment.placeholder).toBe("Add notes, decisions, or context for later stages and reviewers");
  expect(comment.value).toBe("原文 Draft 下書き");
  expect(host.textContent).toContain("No linked tasks yet.");
  expect([...host.querySelectorAll('button[type="submit"]')].map((node) => node.textContent)).toContain("Add external link");
  expect(host.querySelector(".note.bad")?.textContent).toBe("Failed to load image. You can retry.");
  expect(host.querySelector(".file-row strong")?.textContent).toBe(attachment.filename);

  const download = [...host.querySelectorAll("button")].find((node) => node.textContent === "Download")!;
  await act(async () => download.click());
  expect(host.querySelector(".note.bad")?.textContent).toBe("Attachment request failed. Please retry.");
  await choose(host, "zh-CN");
  expect(host.querySelector(".note.bad")?.textContent).toBe("附件请求失败，请重试。");

  const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const upload = new DataTransfer();
  upload.items.add(new File(["preview"], "preview.txt"));
  await act(async () => {
    fileInput.files = upload.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector(".note.bad")?.textContent).toBe("上传中断，请重试");
  await choose(host, "en");
  expect(host.querySelector(".note.bad")?.textContent).toBe("Upload interrupted. Please retry.");
});
