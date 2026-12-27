// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { TASK_STATUSES } from "../shared/vocab.js";

let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["zh-CN", "新建项目", "编辑", "并发配额由设置页的资源池统一管理。", "前往设置页调整", "任务调度", "生产部署"],
  ["en", "New project", "Edit", "Concurrency quotas are managed via resource pools on the Settings page.", "Adjust on the Settings page", "Task scheduling", "生产部署"],
])("keeps resource pools and scheduling on the settings page and shows a read-only summary in the project editor (%s)", async (language, createLabel, editLabel, hint, openSettings, section, poolName) => {
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0]));
  const projects = [{
    id: "pro_a", name: "Project A", summary: "", defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
    worktreeBase: null, worktreeEnabled: true, isDefault: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts,
  }];
  let scheduling = {
    schedulingPolicy: "earlier_first",
    resourcePools: [{ id: "rpl_deploy", name: poolName, scope: "global", targetId: null, capacity: 1, release: "stage" }],
    poolUsage: [{ poolId: "rpl_deploy", partitionId: null, capacity: 1, used: 0, remaining: 1 }],
    version: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const bodies: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    if (init?.method && init.method !== "GET") bodies.push({ url, body });
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/settings/scheduling" && init?.method === "PATCH") {
      const patch = body as { schedulingPolicy?: string; version?: number };
      if (patch.version !== scheduling.version) {
        return Response.json({ error: { code: "conflict", message: "调度规则已被其他地方修改，请刷新后重试。" } }, { status: 409 });
      }
      scheduling = { ...scheduling, schedulingPolicy: patch.schedulingPolicy ?? scheduling.schedulingPolicy, version: scheduling.version + 1, updatedAt: "2026-01-02T00:00:00.000Z" };
      return Response.json(scheduling);
    }
    if (url === "/api/settings/scheduling") return Response.json(scheduling);
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, rules: [{ id: "source", builtin: true, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "source" } }, { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } }], version: 0, updatedAt: null });
    if (url === "/api/projects" && init?.method === "POST") {
      const created = { ...projects[0], id: "pro_new", name: "新项目" };
      projects.unshift(created);
      return Response.json({ project: created }, { status: 201 });
    }
    if (url === "/api/projects/pro_a" && init?.method === "PATCH") {
      const patch = body as { name?: string };
      if (patch.name !== undefined) projects[0] = { ...projects[0]!, name: patch.name };
      return Response.json({ project: projects[0] });
    }
    if (url === "/api/projects") return Response.json({ projects: [...projects] });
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
  expect(dialog().querySelector('select[name="schedulingPolicy"]')).toBeNull();
  expect(dialog().querySelector('input[name="maxConcurrency"]')).toBeNull();
  expect(dialog().textContent).toContain(language === "zh-CN" ? "先提交的任务优先" : "Earlier-submitted tasks first");
  await act(async () => dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(bodies.at(-1)).toEqual({
    url: "/api/projects/pro_a",
    body: expect.not.objectContaining({ schedulingPolicy: expect.anything(), maxConcurrency: expect.anything() }),
  });

  await open(editLabel, "#overview-projects");
  const jump = [...dialog().querySelectorAll("button")].find((item) => item.textContent?.trim() === openSettings);
  expect(jump).toBeDefined();
  await act(async () => jump!.click());
  expect(window.location.pathname).toBe("/settings");
  expect(window.location.hash).toBe("#settings-scheduling");
  const page = host.querySelector("#settings-scheduling");
  expect(page?.textContent).toContain(section);
  expect(page?.textContent).toContain(poolName);
  expect(page?.querySelector('input[name="maxConcurrency-pro_a"]')).toBeNull();
  await vi.waitFor(() => {
    const rule = page?.querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]');
    expect(rule?.value).toBe("earlier_first");
  });

  await act(async () => document.querySelector<HTMLButtonElement>(`.nav-btn[aria-label="${language === "zh-CN" ? "总览" : "Overview"}"]`)!.click());
  await open(createLabel, "#overview-projects");
  expect(dialog().querySelector('select[name="schedulingPolicy"]')).toBeNull();
  expect(dialog().querySelector('input[name="maxConcurrency"]')).toBeNull();
  expect(dialog().textContent).toContain(hint);
  const name = dialog().querySelector<HTMLInputElement>('input[name="name"]')!;
  await act(async () => {
    name.value = "新项目";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  expect(bodies.at(-1)).toMatchObject({
    url: "/api/projects",
    body: expect.not.objectContaining({ schedulingPolicy: expect.anything(), maxConcurrency: expect.anything() }),
  });
  expect((bodies.at(-1)?.body as { name?: string }).name).toBe("新项目");
});
