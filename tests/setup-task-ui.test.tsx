// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TASK_STATUSES, type ProjectDto } from "@shared/types";
import { api } from "../client/src/lib/api";
import { LanguageProvider } from "../client/src/lib/language";
import { Overview } from "../client/src/views/overview";

let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("creates a setup task from the project panel without touching first-run onboarding", async () => {
  const posts: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/setup-task" && init?.method === "POST") {
      posts.push(url);
      await gate;
      return Response.json({ task: { id: "tsk_setup" }, created: true });
    }
    return Response.json({});
  }));
  const opened: string[] = [];
  const host = await render("zh-CN", opened);
  expect(host.querySelector(".onboarding")?.textContent).toContain("创建第一张任务");
  const button = [...host.querySelectorAll("#overview-projects button")].find((item) => item.textContent === "生成初始化任务");
  expect(button).toBeTruthy();
  expect(host.querySelector(".onboarding")?.textContent).not.toContain("生成初始化任务");
  await act(async () => { button?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { button?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(posts).toEqual(["/api/setup-task"]);
  expect(host.querySelector("#overview-projects button[disabled]")?.textContent).toBe("正在生成…");
  await act(async () => { release?.(); });
  expect(opened).toEqual(["tsk_setup"]);
});

it("switches the setup button with the interface language", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const host = await render("en", []);
  expect(host.querySelector("#overview-projects")?.textContent).toContain("Create setup task");
  expect(host.querySelector(".onboarding")?.textContent).toContain("Create your first task");
  expect(api.language).toBe("en");
});

async function render(language: "zh-CN" | "en", opened: string[]): Promise<HTMLElement> {
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];
  const project = {
    id: "prj_folio", name: "folio-task", summary: "", isDefault: true, defaultTemplateId: null,
    defaultConnectionId: null, defaultCwd: "", maxConcurrency: 0, schedulingPolicy: "continue_current" as const,
    worktreeBase: null, worktreeEnabled: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts,
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <Overview
          projects={[project]}
          templates={[]}
          inbox={[]}
          connections={[]}
          onboarding={{ onCreate: () => undefined, onSkip: () => undefined }}
          onOpenTask={(id) => opened.push(id)}
          onOpenProject={() => undefined}
          onOpenStatus={() => undefined}
          onOpenAgents={() => undefined}
          onOpenScheduling={() => undefined}
          onChanged={() => undefined}
        />
      </LanguageProvider>,
    );
  });
  return host;
}
