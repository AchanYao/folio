// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InboxItemDto } from "@shared/dto/inbox";
import { notificationPermission, notifyStageTimeouts } from "../client/src/lib/notifications.js";
import { Overview } from "../client/src/views/overview.js";

let view: Root | null = null;

beforeEach(() => {
  let queue = Promise.resolve();
  vi.spyOn(navigator, "locks", "get").mockReturnValue({ request: (_: string, callback: () => void) => {
    queue = queue.then(callback);
    return queue;
  } } as unknown as LockManager);
});

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function timeoutItem(overrides: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId: "tsk_1",
    title: "长时任务",
    projectName: "Folio",
    status: "in_progress",
    priority: "none",
    reason: "stage_timeout",
    detail: "阶段运行已超过设定阈值。",
    detailByLanguage: {
      "zh-CN": "阶段运行已超过设定阈值，Folio 未自动取消或重跑。",
      en: "The stage passed its threshold. Folio did not cancel or rerun it.",
    },
    updatedAt: "2026-12-03T10:00:00.000Z",
    stageKind: "agent",
    stageName: "开发",
    workflowState: "running",
    waitingSince: "2026-12-03T10:00:00.000Z",
    waitingActor: { kind: "stage_agent", label: "开发" },
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { count: 0, softLimit: 3, hardLimit: 6, parked: false, level: "none" },
    timeout: { runId: "run_1", escalatedAt: "2026-12-03T10:00:00.000Z", mode: "inbox_and_notify" },
    ...overrides,
  };
}

class FakeNotification {
  static permission: NotificationPermission = "default";
  static requestPermission = async (): Promise<NotificationPermission> => {
    FakeNotification.permission = "granted";
    return "granted";
  };
  static instances: Array<{ title: string; options?: NotificationOptions }> = [];
  constructor(title: string, options?: NotificationOptions) {
    FakeNotification.instances.push({ title, options });
  }
}

async function renderOverview(items: InboxItemDto[]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(Overview, {
      projects: [], templates: [], inbox: items, connections: [],
      onOpenTask: () => undefined, onOpenProject: () => undefined, onOpenStatus: () => undefined,
      onOpenAgents: () => undefined, onChanged: () => undefined,
      onOpenScheduling: () => undefined,
      onNewProject: () => undefined,
    }));
  });
  return host;
}

async function until(check: () => void) {
  for (let i = 0; i < 60; i += 1) {
    try {
      check();
      return;
    } catch {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
  }
  check();
}

it("surfaces a stage_timeout inbox item and offers an explicit notification opt-in", async () => {
  vi.stubGlobal("Notification", FakeNotification);
  FakeNotification.permission = "default";
  FakeNotification.instances = [];
  const host = await renderOverview([timeoutItem()]);
  expect(host.textContent).toContain("运行超时");
  expect(host.textContent).toContain("阶段运行已超过设定阈值");
  expect(host.querySelector("#overview-inbox .inbox-next")).toBeNull();
  expect(host.textContent).not.toContain("去 Paseo 检查进展，或继续等待/打回重派");
  const enable = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === "开启浏览器通知");
  expect(enable).toBeDefined();
  await act(async () => enable?.click());
  await until(() => expect(host.textContent).toContain("浏览器通知已开启"));
  expect(localStorage.getItem("folio.timeoutNotifications.enabled.v1")).toBe("1");

  await Promise.all([notifyStageTimeouts([timeoutItem(), timeoutItem()]), notifyStageTimeouts([timeoutItem()])]);
  expect(FakeNotification.instances).toHaveLength(1);
  expect(FakeNotification.instances[0]?.title).toBe("长时任务");
  await notifyStageTimeouts([timeoutItem()]);
  expect(FakeNotification.instances).toHaveLength(1);
  await notifyStageTimeouts([timeoutItem({
    timeout: { runId: "run_1", escalatedAt: "2026-12-03T11:00:00.000Z", mode: "inbox_and_notify" },
  })]);
  expect(FakeNotification.instances).toHaveLength(2);
});

it("does not repeat an active reminder when more than 200 later reminders arrive", async () => {
  vi.stubGlobal("Notification", FakeNotification);
  FakeNotification.permission = "granted";
  FakeNotification.instances = [];
  localStorage.setItem("folio.timeoutNotifications.enabled.v1", "1");
  const first = timeoutItem();
  await notifyStageTimeouts([first]);
  await notifyStageTimeouts(Array.from({ length: 201 }, (_, index) => timeoutItem({ taskId: `tsk_other_${index}` })));
  await notifyStageTimeouts([first]);
  expect(FakeNotification.instances.filter(({ options }) => options?.tag?.startsWith(`${first.taskId}|`))).toHaveLength(1);
});

it("does not offer notifications for inbox-only escalation or a denied permission", async () => {
  vi.stubGlobal("Notification", FakeNotification);
  FakeNotification.permission = "denied";
  const inboxOnly = await renderOverview([timeoutItem({
    timeout: { runId: "run_1", escalatedAt: "2026-12-03T10:00:00.000Z", mode: "inbox" },
  })]);
  expect(inboxOnly.textContent).not.toContain("开启浏览器通知");
  expect(inboxOnly.textContent).not.toContain("浏览器通知已被拒绝");
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  FakeNotification.permission = "denied";
  const denied = await renderOverview([timeoutItem()]);
  const button = [...denied.querySelectorAll("button")].find((item) => item.textContent?.trim() === "浏览器通知已被拒绝");
  expect(button).toBeDefined();
  expect((button as HTMLButtonElement).disabled).toBe(true);
});

it("degrades silently when the browser has no Notification API", async () => {
  vi.stubGlobal("Notification", undefined);
  expect(notificationPermission()).toBe("unsupported");
  await notifyStageTimeouts([timeoutItem()]);
  const host = await renderOverview([timeoutItem()]);
  expect(host.textContent).not.toContain("开启浏览器通知");
});
