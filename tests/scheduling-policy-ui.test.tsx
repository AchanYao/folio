// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { TASK_STATUSES } from "../shared/types.js";

let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["zh-CN", "新建项目", "编辑", "保存", "调度规则", "仅在最大并发大于 0 时生效。改选不会中断正在执行的阶段。", "当前任务优先续跑（默认）", "先提交的任务优先"],
  ["en", "New project", "Edit", "Save", "Scheduling rule", "Applies only when the concurrency limit is above 0. Changing it does not interrupt a running stage.", "Continue current task (default)", "Earlier-submitted tasks first"],
])("shows the scheduling rule beside concurrency and omits an untouched edit (%s)", async (language, createLabel, editLabel, saveLabel, ruleLabel, hint, currentLabel, earlierLabel) => {
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0]));
  const projects = [{
    id: "pro_a", name: "Project A", summary: "", defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
    maxConcurrency: 0, schedulingPolicy: "earlier_first", worktreeBase: null, worktreeEnabled: true,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts,
  }];
  const bodies: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    if (init?.method && init.method !== "GET") bodies.push({ url, body });
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/projects" && init?.method === "POST") {
      const created = { ...projects[0], id: "pro_new", name: "新项目", schedulingPolicy: "continue_current", maxConcurrency: 0 };
      projects.unshift(created);
      return Response.json({ project: created }, { status: 201 });
    }
    if (url === "/api/projects") return Response.json({ projects: [...projects] });
    if (url === "/api/projects/pro_a" && init?.method === "PATCH") return Response.json({ project: projects[0] });
    if (url === "/api/templates") return Response.json({ templates: [] });
    return Response.json({ [url.split(/[/?]/)[2] ?? "items"]: [] });
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

  async function open(label: string, area: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>(`${area} button`)].find((item) => item.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  }

  await open(editLabel, "#overview-projects");
  const edited = dialog().querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]')!;
  const concurrency = dialog().querySelector<HTMLInputElement>('input[name="maxConcurrency"]')!;
  expect(concurrency.value).toBe("0");
  expect(edited.value).toBe("earlier_first");
  expect([...edited.options].map((option) => option.text)).toEqual([currentLabel, earlierLabel]);
  expect(dialog().textContent).toContain(ruleLabel);
  expect(dialog().textContent).toContain(hint);
  await act(async () => dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(bodies.at(-1)).toEqual({ url: "/api/projects/pro_a", body: expect.not.objectContaining({ schedulingPolicy: expect.anything() }) });

  await open(editLabel, "#overview-projects");
  const again = dialog().querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]')!;
  await act(async () => {
    again.value = "continue_current";
    again.dispatchEvent(new Event("change", { bubbles: true }));
    dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  expect(bodies.at(-1)).toMatchObject({ url: "/api/projects/pro_a", body: { schedulingPolicy: "continue_current" } });

  await open(createLabel, ".topbar");
  const createdRule = dialog().querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]')!;
  expect(createdRule.value).toBe("continue_current");
  expect(dialog().textContent).toContain(hint);
  const name = dialog().querySelector<HTMLInputElement>('input[name="name"]')!;
  await act(async () => {
    name.value = "新项目";
    createdRule.value = "earlier_first";
    createdRule.dispatchEvent(new Event("change", { bubbles: true }));
    dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  expect(bodies.at(-1)).toMatchObject({
    url: "/api/projects",
    body: { name: "新项目", schedulingPolicy: "earlier_first" },
  });
  expect(saveLabel.length).toBeGreaterThan(0);
});
