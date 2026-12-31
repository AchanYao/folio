// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { TASK_STATUSES } from "../shared/vocab.js";

let root: Root | undefined;

function template(id: string, name: string) {
  return {
    id, name, description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z",
    stages: [{ id: `stg_${id}`, position: 0, name: "人工", kind: "human_only" }],
  };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("drops a deleted template from the new-task list before the next template fetch returns", async () => {
  const kept = template("tpl_kept", "保留模板");
  const removed = template("tpl_removed", "将被删除");
  let templates = [removed, kept];
  let gate: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const target = String(url);
    if (target.endsWith("/api/meta")) return Response.json({ demo: false });
    if (target.endsWith("/api/auth/me")) return Response.json({ csrf: "csrf", humanName: "负责人" });
    if (target.endsWith("/api/projects")) return Response.json({ projects: [{ id: "prj_a", name: "项目", summary: "", defaultTemplateId: null, counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) }] });
    if (target.endsWith("/api/inbox")) return Response.json({ items: [] });
    if (target.endsWith("/api/connections")) return Response.json({ connections: [] });
    if (target.includes(`/api/templates/${removed.id}/references`)) {
      return Response.json({ template: { id: removed.id, name: removed.name }, references: { projectDefaults: [], eventSourceDefaults: [], eventSourceRoutingRules: [], unboundPreferenceTaskCount: 0, boundTaskCount: 0 } });
    }
    if (method === "DELETE" && target.includes(`/api/templates/${removed.id}`)) {
      templates = templates.filter((item) => item.id !== removed.id);
      gate = Promise.withResolvers<Response>();
      return Response.json({ ok: true, deleted: { id: removed.id, name: removed.name }, affected: { clearedProjects: [], clearedEventSourceDefaults: [], clearedEventSourceRoutingRules: [], unboundPreferenceTaskCount: 0, boundTaskCount: 0 }, auditId: "aud_test" });
    }
    if (method === "GET" && /\/api\/templates$/.test(target)) {
      if (gate) return gate.promise;
      return Response.json({ templates });
    }
    throw new Error(`unexpected ${method} ${target}`);
  });
  localStorage.setItem("folio.interface-language", "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  history.replaceState(null, "", "/templates");
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  await act(async () => {});
  expect(document.body.textContent).toContain("将被删除");

  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
  expect(optionNames()).toContain("将被删除");
  expect(optionNames()).toContain("保留模板");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector("[role=dialog]")).toBeNull();

  await click("删除模板");
  await click("确认删除");
  expect(document.body.textContent).toContain("模板已删除");
  expect(document.body.textContent).not.toContain("将被删除");
  expect(document.querySelector("[role=dialog]")).toBeNull();

  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
  expect(optionNames()).toContain("保留模板");
  expect(optionNames()).not.toContain("将被删除");
  await act(async () => { gate?.resolve(Response.json({ templates })); });
  expect(document.body.textContent).toContain("保留模板");
  expect(optionNames()).not.toContain("将被删除");
});

function optionNames(): string[] {
  const dialog = document.querySelector("[role=dialog]");
  const select = dialog?.querySelector("select[aria-label='流程模板']");
  return [...select?.querySelectorAll("option") ?? []].map((option) => option.textContent ?? "");
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => (button as HTMLButtonElement).click());
}
