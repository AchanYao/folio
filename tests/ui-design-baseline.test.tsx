// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";

const repo = "https://github.com/AchanYao/folio";
let root: Root | undefined;

async function mount(path = "/", { authRequired = true }: { authRequired?: boolean } = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  window.history.replaceState(null, "", path);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections: [] });
    if (url === "/api/templates") return Response.json({ templates: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const view = root = createRoot(host);
  await act(async () => view.render(<App />));
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps only search and New task in the top bar and moves system controls into the rail footer", async () => {
  const host = await mount();
  const topbar = host.querySelector<HTMLElement>(".topbar")!;
  expect(topbar.querySelector("input.search")).not.toBeNull();
  expect([...topbar.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual(["新建任务"]);
  expect(topbar.querySelector(".language-select, .theme-toggle, .github-link, .sign-out")).toBeNull();

  expect(host.querySelector(".brand p")).toBeNull();
  const footer = host.querySelector<HTMLElement>(".rail-footer")!;
  const language = footer.querySelector<HTMLSelectElement>(".rail-utilities .language-select")!;
  expect(language.className).toContain("ui-select");
  expect(language.getAttribute("data-size")).toBe("sm");
  expect(footer.querySelector(".rail-utilities .theme-toggle")).not.toBeNull();
  const link = footer.querySelector<HTMLAnchorElement>(`.rail-utilities a[href="${repo}"]`)!;
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("aria-label")).toBe("在 GitHub 上给 Folio 点星");
  expect(footer.querySelector(".rail-utilities .sign-out")?.getAttribute("aria-label")).toBe("退出");
  for (const selector of [".language-select", ".theme-toggle", ".github-link", ".sign-out"]) {
    expect(document.querySelectorAll(selector)).toHaveLength(1);
  }
});

it("moves New project into the overview projects header and drops the top-bar wording", async () => {
  const host = await mount("/");
  const projects = host.querySelector<HTMLElement>("#overview-projects")!;
  const buttons = [...projects.querySelectorAll<HTMLButtonElement>(".pool-head .pool-tools button")];
  expect(buttons.map((button) => button.textContent?.trim())).toEqual(["新建项目", "生成初始化任务"]);
  expect(projects.querySelector(".empty p")?.textContent).not.toContain("顶部");
  expect(projects.querySelector(".empty p")?.textContent).toContain("「项目」区块的「新建项目」");

  await act(async () => buttons[0]!.click());
  expect(document.querySelector('[role="dialog"] .dialog-title')?.textContent).toBe("新建项目");
});

it("puts the same system utilities in the Manage dialog and uses the shared Select primitives", async () => {
  const host = await mount("/settings");
  await vi.waitFor(() => {
    const rule = host.querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]');
    expect(rule).not.toBeNull();
    expect(rule!.className).toContain("ui-select");
    expect(rule!.getAttribute("data-size")).toBe("default");
  });
  const railLanguage = host.querySelector<HTMLSelectElement>(".rail-footer .language-select")!;
  expect(railLanguage.className).toContain("ui-select");
  expect(railLanguage.getAttribute("data-size")).toBe("sm");

  const manage = host.querySelector<HTMLButtonElement>(".manage-toggle")!;
  await act(async () => manage.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector(".manage-menu")).not.toBeNull();
  expect(dialog.querySelector(".manage-utilities .language-select")?.classList.contains("ui-select")).toBe(true);
  expect(dialog.querySelector(".manage-utilities .theme-toggle")).not.toBeNull();
  expect(dialog.querySelector(`.manage-utilities a[href="${repo}"]`)).not.toBeNull();
  expect(dialog.querySelector(".manage-utilities .sign-out")?.getAttribute("aria-label")).toBe("退出");

  const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "取消")!;
  await act(async () => cancel.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelectorAll(".manage-utilities .language-select")).toHaveLength(0);
  expect(document.querySelectorAll(".language-select")).toHaveLength(1);
});

it("hides the sign-out control in the rail footer when passphrase protection is off", async () => {
  const host = await mount("/", { authRequired: false });
  expect(host.querySelector(".rail-footer .sign-out")).toBeNull();
  const manage = host.querySelector<HTMLButtonElement>(".manage-toggle")!;
  await act(async () => manage.click());
  expect(document.querySelector(".manage-utilities .sign-out")).toBeNull();
});