// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TASK_STATUSES } from "@shared/vocab";
import type { ProjectDto } from "@shared/dto/task";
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

it("creates a setup task from the project panel without auto-start or finishing the guide", async () => {
  const bodies: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/setup-task" && init?.method === "POST") {
      bodies.push(String(init.body));
      await gate;
      return Response.json({ task: { id: "tsk_setup" }, created: true });
    }
    return Response.json({});
  }));
  const opened: string[] = [];
  const finished = { completed: 0 };
  const host = await render("zh-CN", opened, { connected: true, onComplete: () => finished.completed++ });
  expect(host.querySelector(".onboarding")?.textContent).toContain("开始初始化");
  expect(host.querySelector(".onboarding")?.textContent).toContain("不会创建或修改");
  expect(host.querySelector(".onboarding")?.textContent).toContain("不创建或修改项目");
  expect(host.querySelector(".onboarding")?.textContent).toContain("工作流模板");
  expect(host.querySelector(".onboarding")?.textContent).not.toContain("导入的项目");
  const button = [...host.querySelectorAll("#overview-projects button")].find((item) => item.textContent === "生成初始化任务");
  expect(button).toBeTruthy();
  expect(host.querySelector(".onboarding")?.textContent).not.toContain("生成初始化任务");
  await act(async () => { button?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { button?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(bodies).toEqual(["{}"]);
  expect(host.querySelector("#overview-projects button[disabled]")?.textContent).toBe("正在生成…");
  expect(host.querySelector<HTMLButtonElement>(".onboarding button")?.disabled).toBe(true);
  expect(finished.completed).toBe(0);
  await act(async () => { release?.(); });
  expect(opened).toEqual(["tsk_setup"]);
  expect(finished.completed).toBe(0);
  expect(host.querySelector(".onboarding")).not.toBeNull();
});

it("shares the setup lock so the guide start cannot run beside the project button", async () => {
  const bodies: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/setup-task" && init?.method === "POST") {
      bodies.push(String(init.body));
      await gate;
      return Response.json({ task: { id: "tsk_setup" }, created: true, started: true });
    }
    return Response.json({});
  }));
  const host = await render("zh-CN", [], { connected: true });
  const start = [...host.querySelectorAll(".onboarding button")].find((item) => item.textContent === "开始初始化");
  const panel = [...host.querySelectorAll("#overview-projects button")].find((item) => item.textContent === "生成初始化任务");
  await act(async () => { start?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { panel?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(bodies).toEqual(['{"autoStart":true}']);
  expect(host.querySelector(".onboarding button[disabled]")?.textContent).toBe("正在开始…");
  expect(panel?.hasAttribute("disabled")).toBe(true);
  await act(async () => { release?.(); });
});

it("switches the setup button and the guide with the interface language", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const host = await render("en", [], { connected: false });
  expect(host.querySelector("#overview-projects")?.textContent).toContain("Create setup task");
  expect(host.querySelector(".onboarding")?.textContent).toContain("Connect Paseo");
  expect(host.querySelector(".onboarding")?.textContent).toContain("until you confirm");
  expect(host.querySelector(".onboarding")?.textContent).toContain("does not create or modify projects");
  expect(host.querySelector(".onboarding")?.textContent).not.toContain("projects and workflows to import");
  expect(api.language).toBe("en");
});

async function render(
  language: "zh-CN" | "en",
  opened: string[],
  guide: { connected: boolean; onComplete?: () => void },
): Promise<HTMLElement> {
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];
  const project = {
    id: "prj_folio", name: "folio-task", summary: "", isDefault: true, defaultTemplateId: null,
    defaultConnectionId: null, defaultCwd: "", maxConcurrency: 0, schedulingPolicy: "continue_current" as const,
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    worktreeBase: null, worktreeEnabled: true, version: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", counts,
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
          onboarding={{
            connected: guide.connected,
            onConnect: () => undefined,
            onOpen: () => guide.onComplete?.(),
            onSkip: () => undefined,
          }}
          onOpenTask={(id) => opened.push(id)}
          onOpenProject={() => undefined}
          onOpenStatus={() => undefined}
          onOpenAgents={() => undefined}
          onOpenScheduling={() => undefined}
          onNewProject={() => undefined}
          onChanged={() => undefined}
        />
      </LanguageProvider>,
    );
  });
  return host;
}
