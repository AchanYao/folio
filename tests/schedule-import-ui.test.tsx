// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../client/src/lib/api.js";
import { Schedules } from "../client/src/views/schedules.js";
import type { ProjectDto } from "../shared/dto/task.js";
import type { ScheduleDetailDto, ScheduleRunDto } from "../shared/dto/schedules.js";
import type { TaskStatus } from "../shared/vocab.js";

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.csrf = "csrf_ui";
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  api.csrf = null;
  vi.unstubAllGlobals();
});

const now = "2026-12-01T01:00:00.000Z";
const counts = { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 } satisfies Record<TaskStatus, number>;
const project: ProjectDto = {
  id: "prj_follow", name: "跟进项目", summary: "", defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
  defaultModelCandidates: [], defaultPromptTemplate: "",
  archivedAt: null,
  maxConcurrency: 0, worktreeBase: null, worktreeEnabled: true, version: 0, createdAt: now, updatedAt: now, counts,
  isDefault: false,
};
const schedule: ScheduleDetailDto = {
  id: "sch_morning", connectionId: "con_host", connectionName: "早报机", name: "早报", prompt: "汇总今天的变更",
  promptRedacted: false, cadence: { type: "cron", expression: "0 9 * * *" }, target: { type: "agent", agentId: "agt_target" },
  status: "active", createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: now, pausedAt: null, expiresAt: null, maxRuns: null, runs: [],
};
const hosts = { hosts: [{ connectionId: schedule.connectionId, connectionName: schedule.connectionName, online: true, error: null, schedules: [schedule] }] };

function run(patch: Partial<ScheduleRunDto> & Pick<ScheduleRunDto, "id" | "status">): ScheduleRunDto {
  return {
    scheduledFor: now, startedAt: now, endedAt: now, agentId: "agt_import", workspaceId: "ws_import", output: null, error: null, ...patch,
  };
}

const runs: ScheduleRunDto[] = [
  run({ id: "run_ok", status: "succeeded", output: "发现登录页文案过期，需要跟进。\n<script>alert(1)</script>" }),
  run({ id: "run_fail", status: "failed", output: "失败了", error: "退出码 1" }),
  run({ id: "run_busy", status: "running", output: "还在跑", endedAt: null }),
  run({ id: "run_blank", status: "succeeded", output: "   " }),
  run({
    id: "run_done", status: "succeeded", output: "已经导入",
    importedTask: { id: "tsk_old", title: "已有待办", projectId: project.id, projectName: project.name, status: "backlog", workflowState: "idle" },
  }),
];

const preview = {
  existingTask: null,
  source: {
    connectionId: schedule.connectionId, connectionName: schedule.connectionName, scheduleId: schedule.id, scheduleName: schedule.name,
    runId: "run_ok", status: "succeeded", scheduledFor: now, startedAt: now, endedAt: now, agentId: "agt_import", workspaceId: "ws_import",
  },
  draft: { title: "定时运行待办：早报", description: "来源快照\n宿主机：早报机（con_host）\n\n输出\n发现登录页文案过期，需要跟进。\n<script>alert(1)</script>" },
  truncation: { truncated: true, originalOutputLength: 24000, savedOutputLength: 18000, maxDescriptionLength: 20000 },
  previewToken: "prv_seen",
};

async function mount(view: ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(view));
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

function setSelect(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

it("previews a succeeded run, refuses the others, and creates nothing until confirm", async () => {
  const posts: Array<{ url: string; body: unknown; csrf: string | null }> = [];
  const opened: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/schedules") return Response.json(hosts);
    if (path === `/api/connections/${schedule.connectionId}/schedules/${schedule.id}`) return Response.json({ schedule });
    if (path === `/api/connections/${schedule.connectionId}/schedules/${schedule.id}/logs`) return Response.json({ runs });
    if (path.endsWith("/task-preview")) {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-desk-csrf")).toBe("csrf_ui");
      return Response.json(preview);
    }
    if (path.endsWith("/task") && init?.method === "POST") {
      const headers = new Headers(init.headers);
      posts.push({ url: path, body: JSON.parse(String(init.body)), csrf: headers.get("x-desk-csrf") });
      return Response.json({
        created: true,
        deduplicated: false,
        task: { id: "tsk_new", projectId: project.id, projectName: project.name, title: "定时运行待办：早报", status: "backlog", workflowState: "idle" },
      });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  await mount(createElement(Schedules, { connections: [], projects: [project], onOpenTask: (id) => opened.push(id) }));
  await click(document.querySelector<HTMLButtonElement>(`[data-schedule-id="${schedule.id}"]`) ?? undefined);
  const cards = [...document.querySelectorAll(".run-card")];
  expect(cards).toHaveLength(5);
  expect(button("转为待办", cards[0]!)).toBeDefined();
  for (const card of cards.slice(1, 4)) expect(button("转为待办", card)).toBeUndefined();
  expect(cards[4]?.textContent).toContain("已建待办");
  expect(button("打开任务", cards[4]!)).toBeDefined();
  await click(button("打开任务", cards[4]!));
  expect(opened).toEqual(["tsk_old"]);
  expect(posts).toHaveLength(0);

  await click(button("转为待办", cards[0]!));
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("早报机");
  expect(dialog?.textContent).toContain("con_host");
  expect(dialog?.textContent).toContain("sch_morning");
  expect(dialog?.textContent).toContain("run_ok");
  expect(dialog?.textContent).toContain("原脱敏输出 24000 个字符，保留 18000 个字符");
  expect(dialog?.textContent).toContain("<script>alert(1)</script>");
  expect(dialog?.querySelector("script")).toBeNull();
  const previewBox = dialog?.querySelector(".import-preview");
  expect(previewBox?.textContent).toContain("发现登录页文案过期");
  expect(previewBox?.className).toContain("import-preview");
  expect((button("确认创建") as HTMLButtonElement).disabled).toBe(true);
  await click(button("取消"));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(posts).toHaveLength(0);

  await click(button("转为待办"));
  await act(async () => setSelect(document.querySelector<HTMLSelectElement>('[aria-label="选择项目"]')!, project.id));
  expect((button("确认创建") as HTMLButtonElement).disabled).toBe(false);
  await click(button("确认创建"));
  expect(posts).toEqual([{
    url: `/api/connections/${schedule.connectionId}/schedules/${schedule.id}/runs/run_ok/task`,
    body: { projectId: project.id, title: "定时运行待办：早报", previewToken: "prv_seen" },
    csrf: "csrf_ui",
  }]);
  expect(opened).toEqual(["tsk_old", "tsk_new"]);
});

it("shows a Chinese error and does not offer confirm when the preview is refused", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    const path = String(url);
    if (path === "/api/schedules") return Response.json(hosts);
    if (path === `/api/connections/${schedule.connectionId}/schedules/${schedule.id}`) return Response.json({ schedule });
    if (path === `/api/connections/${schedule.connectionId}/schedules/${schedule.id}/logs`) {
      return Response.json({ runs: [run({ id: "run_ok", status: "succeeded", output: "看起来能建" })] });
    }
    if (path.endsWith("/task-preview")) return Response.json({ error: { message: "只有成功的运行可以转为待办。" } }, { status: 409 });
    throw new Error(`Unexpected request: ${path}`);
  });
  await mount(createElement(Schedules, { connections: [], projects: [project], onOpenTask: () => {} }));
  await click(document.querySelector<HTMLButtonElement>(`[data-schedule-id="${schedule.id}"]`) ?? undefined);
  await click(button("转为待办"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("只有成功的运行可以转为待办。");
  expect(button("确认创建")).toBeUndefined();
});
