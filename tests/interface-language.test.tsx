// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { translate } from "../client/src/lib/messages.js";
import { WorktreeBaseField } from "../client/src/components/worktree-base-field.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { FilesPanel } from "../client/src/views/detail/files.js";
import { LinksPanel } from "../client/src/views/detail/links.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import type { AttachmentDto } from "../shared/dto/collaboration.js";
import type { TaskLinkDto } from "../shared/dto/task.js";

let root: Root | undefined;
const githubLink = 'a[href="https://github.com/AchanYao/folio"]';

async function mount(languages: string[], signedIn = false, demo = true) {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  api.csrf = null;
  vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo, dataDirName: demo ? "demo" : "daily" });
    if (url === "/api/auth/logout") {
      signedIn = false;
      return Response.json({ ok: true });
    }
    if (!signedIn) return Response.json({}, { status: 401 });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    return Response.json({ [url.slice(5)]: [] });
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return host;
}

async function choose(host: HTMLElement, language: string) {
  const selector = host.querySelector<HTMLSelectElement>(".language-select")!;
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
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  [["fr-FR", "zh-TW", "en-US"], null, "zh-CN", "进入 Folio", "本机口令"],
  [["de", "ja"], null, "en", "Enter Folio", "Local passphrase"],
  [["en-US"], "zh-CN", "zh-CN", "进入 Folio", "本机口令"],
  [["zh-CN"], "en", "en", "Enter Folio", "Local passphrase"],
] as const)("renders sign-in without a picker (browser %j, saved %s)", async (languages, saved, lang, submit, label) => {
  if (saved) localStorage.setItem("folio.interface-language", saved);
  const host = await mount([...languages]);
  expect(host.textContent).toContain(submit);
  expect(host.textContent).toContain(label);
  expect(document.documentElement.lang).toBe(lang);
  expect(host.querySelector("select, [aria-label='Language'], [aria-label='界面语言']")).toBeNull();
  expect(document.querySelector(githubLink)).toBeNull();
  expect(localStorage.getItem("folio.interface-language")).toBe(saved);
});

it.each([
  ["zh-CN", "使用站点管理员设置的口令。"],
  ["en", "Use the passphrase set by the site administrator."],
])("shows daily login help without referring to a file (%s)", async (language, help) => {
  const host = await mount([language], false, false);
  expect(host.querySelector(".login-card")?.textContent).toContain(help);
  expect(host.textContent).not.toContain("owner-passphrase.txt");
});

it("keeps one bilingual, accessible GitHub link in the signed-in rail footer and reaches it from the manage dialog", async () => {
  const host = await mount(["zh-CN"], true);
  const expectLink = (label: string) => {
    expect(document.querySelectorAll(githubLink)).toHaveLength(1);
    const link = host.querySelector<HTMLAnchorElement>(`.rail-footer ${githubLink}`)!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("aria-label")).toBe(label);
    expect(link.getAttribute("title")).toBe(label);
    expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  };
  expectLink("在 GitHub 上给 Folio 点星");
  const rail = host.querySelector("aside.rail")!;
  expect([...rail.children].map((child) => child.className)).toEqual(["brand", "nav", "rail-footer"]);
  await choose(host, "en");
  expectLink("Star Folio on GitHub");

  const newProject = [...host.querySelectorAll("button")].find((item) => item.textContent === "New project")!;
  await act(async () => newProject.click());
  const projectDialog = document.querySelector('[role="dialog"]')!;
  expect(projectDialog.textContent).toContain("New project");
  expect(host.contains(projectDialog)).toBe(false);
  expect(projectDialog.querySelector(githubLink)).toBeNull();
  expect(document.querySelectorAll(githubLink)).toHaveLength(1);
  await act(async () => projectDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  const manage = [...host.querySelectorAll("button")].find((item) => item.textContent === "Manage")!;
  await act(async () => manage.click());
  const manageDialog = document.querySelector('[role="dialog"]')!;
  expect(manageDialog.textContent).toContain("Manage");
  expect(host.contains(manageDialog)).toBe(false);
  expect(manageDialog.querySelector(`.manage-utilities ${githubLink}`)?.getAttribute("aria-label")).toBe("Star Folio on GitHub");
  expect(manageDialog.querySelector(".manage-utilities .language-select")).not.toBeNull();
  expect(manageDialog.querySelector(".manage-utilities .theme-toggle")).not.toBeNull();
  expect(manageDialog.querySelector(".manage-utilities .sign-out")).not.toBeNull();
  await act(async () => manageDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelectorAll(githubLink)).toHaveLength(1);
});

it("keeps the top-bar choice on a fresh render and after sign-out", async () => {
  const host = await mount(["zh-CN"], true);
  await choose(host, "en");
  await choose(host, "zh-CN");
  await choose(host, "en");
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  const reloaded = await mount(["zh-CN"], true);
  expect(reloaded.querySelector<HTMLSelectElement>(".rail-footer .language-select")?.value).toBe("en");
  const signOut = [...reloaded.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Sign out");
  expect(signOut).toBeDefined();
  await act(async () => signOut!.click());
  expect(reloaded.textContent).toContain("Enter Folio");
  expect(reloaded.querySelector("select, [aria-label='Language'], [aria-label='界面语言']")).toBeNull();
  expect(localStorage.getItem("folio.interface-language")).toBe("en");
});

it("can switch in the rail footer when storage throws", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  const host = await mount(["de", "ja"], true);
  expect(document.documentElement.lang).toBe("en");
  await choose(host, "zh-CN");
  expect(host.querySelector(".sign-out")?.getAttribute("aria-label")).toBe("退出");
  expect(document.documentElement.lang).toBe("zh-CN");
});

it("ignores an unsupported saved value and uses navigator.language if languages is empty", async () => {
  localStorage.setItem("folio.interface-language", "zh-TW");
  vi.spyOn(navigator, "language", "get").mockReturnValue("en-GB");
  const host = await mount([]);
  expect(host.textContent).toContain("Enter Folio");
  expect(localStorage.getItem("folio.interface-language")).toBe("zh-TW");
  expect(host.querySelector("select, [aria-label='Language'], [aria-label='界面语言']")).toBeNull();
});

it.each([
  [["en-US"], "zh-CN", null, "en"],
  [["zh-CN"], "zh-CN", "en", "en"],
  [["en-US"], "en-US", "zh-CN", "zh-CN"],
  [["fr-FR", "zh-TW", "en-US"], "fr-FR", "zh-TW", "zh-CN"],
  [[], "en-GB", "zh-TW", "en"],
  [["fr", "ja"], "ja", null, "en"],
  [["zh-Hans"], "en-US", "throws", "zh-CN"],
  [["en-US"], "zh-CN", "throws", "en"],
] as const)("sets the first-frame lang (browser %j, fallback %s, stored %s)", async (languages, fallback, saved, expected) => {
  const html = readFileSync(path.resolve(import.meta.dirname, "../client/index.html"), "utf8");
  const rootBeforeReact = { lang: html.match(/<html lang="([^"]+)"/)?.[1], dataset: {}, style: {} };
  const getItem = (key: string) => {
    if (saved === "throws") throw new Error("storage unavailable");
    return key === "folio.interface-language" ? saved : null;
  };
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    runInNewContext(script!, {
      document: { documentElement: rootBeforeReact }, localStorage: { getItem },
      navigator: { languages, language: fallback }, window: {},
    });
  }
  if (saved === "throws") vi.stubGlobal("localStorage", { getItem });
  else if (saved) localStorage.setItem("folio.interface-language", saved);
  vi.spyOn(navigator, "language", "get").mockReturnValue(fallback);
  await mount([...languages]);
  expect(rootBeforeReact.lang).toBe(expected);
  expect(document.documentElement.lang).toBe(expected);
});

it("updates the displayed worktree branch error without re-requesting it", async () => {
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async () => Response.json({ error: {
    code: "paseo_unavailable", message: "This connection cannot read branches.", translations: {
      en: { message: "This connection cannot read branches." }, "zh-CN": { message: "这条连接不能读取分支。" },
    },
  } }, { status: 502 }));
  vi.stubGlobal("fetch", fetch);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />
    <WorktreeBaseField connectionId="host" cwd="/project" value="" onChange={() => {}} />
  </LanguageProvider>));
  expect(host.querySelector(".note.bad")?.textContent).toBe("This connection cannot read branches.");
  await choose(host, "zh-CN");
  expect(host.querySelector(".note.bad")?.textContent).toBe("这条连接不能读取分支。");
  await choose(host, "en");
  expect(host.querySelector(".note.bad")?.textContent).toBe("This connection cannot read branches.");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([[0, "attachments", "tasks"], [1, "attachment", "task"], [2, "attachments", "tasks"]] as const)(
  "uses English singular forms only at one (%d)", (count, attachments, tasks) => {
    expect.soft(translate("en", "attachmentsUploaded", count)).toBe(`Uploaded ${count} ${attachments}`);
    expect(translate("en", "deleteProjectPrompt", "原文", "prj_a", count)).toBe(
      `Delete “原文” (ID: prj_a) and its ${count} ${tasks}? Workflow templates and host connections will be kept.`,
    );
  },
);

it("sorts the project filter and quotes the closed upstream title in the current locale", async () => {
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const peer = { id: "upstream", title: "原文 Upstream", projectId: "zh", projectName: "北京", status: "closed", currentStageName: null, workflowState: "idle" , taskTypeId: null, taskType: null } as const;
  const link: TaskLinkDto = {
    id: "link", sourceTaskId: peer.id, targetTaskId: "current", relation: "blocks", peer, unlockStageId: null,
    unlockStageName: null, createdBy: "Owner", createdAt: "2026-01-01",
  };
  vi.stubGlobal("fetch", async () => Response.json({ tasks: [peer, { ...peer, id: "other", projectId: "en", projectName: "Zebra" }] }));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />
    <LinksPanel taskId="current" links={[link]} closedUpstreamIds={[peer.id]} stages={[]} onOpen={() => {}} onChanged={async () => {}} />
  </LanguageProvider>));
  const options = (label: string) => Array.from(host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!.options).slice(1).map((option) => option.text);
  expect.soft(options("Filter by project")).toEqual(["Zebra", "北京"]);
  expect.soft(host.querySelector(".file-row .note")?.textContent).toContain("“原文 Upstream”");
  await choose(host, "zh-CN");
  expect(options("按项目筛选")).toEqual(["北京", "Zebra"]);
  expect(host.querySelector(".file-row .note")?.textContent).toContain("「原文 Upstream」");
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
  for (const [label, area] of [[newProject, "#overview-projects"]]) {
    await open(label, area);
    expect(dialog().hasAttribute("aria-describedby")).toBe(false);
    expect(dialog().hasAttribute("lang")).toBe(false);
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
  await open(edit, "#overview-projects");
  expect(dialog().querySelector('input[name="maxConcurrency"]')).toBeNull();
  expect(dialog().querySelector('select[name="schedulingPolicy"]')).toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();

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
    <ActivityPanel taskId={attachment.taskId} comments={[]} onChanged={() => {}} />
    <LinksPanel taskId={attachment.taskId} links={[]} stages={[]} onOpen={() => {}} onChanged={async () => {}} />
    <FilesPanel taskId={attachment.taskId} attachments={[attachment]} artifacts={[]} onChanged={() => {}} />
  </LanguageProvider>));
  const comment = host.querySelector("textarea")!;
  expect(comment.placeholder).toBe("记录补充说明、结论或给后续阶段的备注");
  expect(host.textContent).toContain("还没有关联任务。");
  expect([...host.querySelectorAll('button[type="submit"]')].map((node) => node.textContent)).toContain("添加外链");
  expect(host.querySelector(".note.bad")?.textContent).toBe("图片加载失败，可重试。");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(comment, "原文 Draft 下書き");
    comment.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(host, "en");
  expect(comment.placeholder).toBe("Add notes, decisions, or context for later stages");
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
