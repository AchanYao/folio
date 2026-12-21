// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { formatWhen } from "../client/src/lib/format.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";

const now = Date.parse("2026-10-12T12:00:00.000Z");
const before = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const base: InboxItemDto = {
  taskId: "permission", title: "Permission case", projectName: "Folio", status: "blocked", priority: "none", reason: "permission", detail: "Legacy detail",
  detailByLanguage: { "zh-CN": "等待处理权限", en: "Waiting for permission" }, updatedAt: before(0), workflowState: "blocked",
  stageKind: "agent", stageName: "Implementation", waitingSince: before(25), blockedDependentsCount: 0, blockedDependents: [],
  rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false }, waitingActor: { kind: "stage_agent", label: "Paseo session" },
};
const items: InboxItemDto[] = [
  base,
  { ...base, taskId: "paused", title: "Paused case", waitingSince: before(300), waitingActor: { kind: "stage_agent", label: "Implementation" },
    rejectRisk: { ...base.rejectRisk, parked: true, level: "hard_limit" } },
  { ...base, taskId: "impact", title: "Impact case", waitingSince: before(3 * 24 * 60), blockedDependentsCount: 4,
    blockedDependents: ["Migration", "Release", "Docs"].map((title) => ({ taskId: title, title, unlockStageName: null })),
    rejectRisk: { ...base.rejectRisk, count: 3, level: "soft_limit" }, stageName: null, stageKind: null,
    reason: "awaiting_review", detail: "等 Jordan 验收。回合结束不等于通过。",
    detailByLanguage: { "zh-CN": "等 Jordan 验收。回合结束不等于通过。", en: "Waiting for Jordan to accept. A finished turn is not an approval." },
    waitingActor: { kind: "reviewer", label: "Jordan" } },
  { ...base, taskId: "limit", title: "Hard-limit case", waitingSince: before(300),
    rejectRisk: { ...base.rejectRisk, count: 6, level: "hard_limit" } },
];

let root: Root | undefined;

async function mount(path: string, language: "en" | "zh-CN", inbox: InboxItemDto[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Date, "now").mockReturnValue(now);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  localStorage.setItem("folio.onboarding.v1", "skipped");
  history.replaceState(null, "", path);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: inbox });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({ [url.slice(5)]: [] });
  }));
  const view = root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view.render(<App />));
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

const inboxRows = () => [...document.querySelectorAll<HTMLButtonElement>("#overview-inbox .row-link")];
const order = () => inboxRows().map((row) => row.querySelector(".row-title")?.textContent);

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  history.replaceState(null, "", "/");
  api.csrf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps priority as the default and switches to waiting/impact without mutating that order", async () => {
  await mount("/", "en", items);
  expect(order()).toEqual(["Permission case", "Paused case", "Impact case", "Hard-limit case"]);
  await click("Longest wait");
  expect(order()).toEqual(["Impact case", "Paused case", "Hard-limit case", "Permission case"]);
  await click("Most blocked");
  expect(order()).toEqual(["Impact case", "Permission case", "Paused case", "Hard-limit case"]);
  await click("Priority");
  expect(order()).toEqual(["Permission case", "Paused case", "Impact case", "Hard-limit case"]);
  expect(document.querySelector('#overview-inbox [aria-pressed="true"]')?.textContent).toBe("Priority");
});

it("keeps server priority order for ties when switching between waiting and impact", async () => {
  const tied: InboxItemDto[] = [
    { ...base, taskId: "urgent", title: "Urgent review", reason: "awaiting_review", priority: "urgent", waitingSince: before(60), blockedDependentsCount: 1 },
    { ...base, taskId: "high", title: "High review", reason: "awaiting_review", priority: "high", waitingSince: before(60), blockedDependentsCount: 1 },
    { ...base, taskId: "low", title: "Low review", reason: "awaiting_review", priority: "low", waitingSince: before(60), blockedDependentsCount: 1 },
  ];
  await mount("/", "en", tied);
  expect(order()).toEqual(["Urgent review", "High review", "Low review"]);
  await click("Longest wait");
  expect(order()).toEqual(["Urgent review", "High review", "Low review"]);
  await click("Most blocked");
  expect(order()).toEqual(["Urgent review", "High review", "Low review"]);
  await click("Priority");
  expect(order()).toEqual(["Urgent review", "High review", "Low review"]);
});

it.each([
  { language: "en", times: ["Waiting 25m", "Waiting 5h", "Waiting 3d"], detail: "Waiting for permission", impact: "Blocks 4 downstream", soft: "High send-back risk (3/6)", paused: "Send-back paused", limit: "Send-back limit (6/6)" },
  { language: "zh-CN", times: ["已等 25 分钟", "已等 5 小时", "已等 3 天"], detail: "等待处理权限", impact: "阻塞 4 个下游", soft: "高打回风险（3/6）", paused: "自动打回挂起", limit: "自动打回达上限（6/6）" },
] as const)("shows waiting, actor, risk and downstream context in $language", async ({ language, times, detail, impact, soft, paused, limit }) => {
  await mount("/", language, items);
  const [permission, parked, blocked, hard] = inboxRows();
  for (const [index, time] of times.entries()) {
    const stamp = inboxRows()[index]?.querySelector("time");
    expect(stamp?.textContent).toBe(time);
    expect(stamp?.title).toBe(formatWhen(items[index]!.waitingSince, language, "absolute"));
  }
  expect(permission?.textContent).toContain("Implementation · Paseo session");
  expect(permission?.textContent).toContain(detail);
  expect(permission?.querySelector('[data-kind$="_limit"], .inbox-impact')).toBeNull();
  expect(parked?.textContent?.match(/Implementation/g)).toHaveLength(1);
  expect(parked?.textContent).toContain(paused);
  expect(blocked?.textContent).not.toContain("Jordan");
  expect(blocked?.textContent).toContain(language === "en" ? "Waiting for human acceptance." : "等待人工验收。");
  expect(blocked?.textContent).toContain(soft);
  expect(blocked?.textContent).toContain(impact);
  for (const title of ["Migration", "Release", "Docs"]) expect(blocked?.textContent).toContain(title);
  expect(blocked?.textContent).toContain(language === "en" ? "+1 more" : "及另外 1 项");
  expect(hard?.textContent).toContain(limit);
});

it("uses updatedAt for a legacy response missing waitingSince", async () => {
  const legacy = { ...base, waitingSince: "", updatedAt: before(25) };
  await mount("/", "en", [legacy]);
  expect(inboxRows()[0]?.querySelector("time")?.textContent).toBe("Waiting 25m");
});

it("links from both Board and List to the same Overview inbox heading", async () => {
  await mount("/tasks", "en", items);
  const label = "Needs you (4)";
  expect(inboxRows()).toEqual([]);
  await click(label);
  expect(location.pathname + location.hash).toBe("/#overview-inbox-heading");
  expect(document.activeElement?.id).toBe("overview-inbox-heading");
  await act(async () => history.back());
  expect(location.pathname).toBe("/tasks");
  await click("List");
  expect(inboxRows()).toEqual([]);
  await click(label);
  expect(document.activeElement?.id).toBe("overview-inbox-heading");
  expect(order()[0]).toBe("Permission case");
});

it("omits the task toolbar link when the inbox is empty", async () => {
  await mount("/tasks", "zh-CN", []);
  expect(document.querySelector(".toolbar")?.textContent).not.toContain("需要我处理");
});

it("keeps the collapsed sidebar and inbox count while opening Needs you from the task list", async () => {
  await mount("/tasks", "en", items);
  await click("List");
  const toggle = document.querySelector<HTMLButtonElement>('.rail button[aria-label="Collapse sidebar"]');
  expect(toggle).not.toBeNull();
  await act(async () => toggle!.click());

  await click("Needs you (4)");
  expect(location.pathname + location.hash).toBe("/#overview-inbox-heading");
  expect(document.activeElement?.id).toBe("overview-inbox-heading");
  expect(document.querySelector('.rail button[aria-label="Overview"][aria-current="page"] .count')?.textContent).toBe("4");
  expect(document.querySelector('.rail button[aria-label="Expand sidebar"]')?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => history.back());
  expect(location.pathname + location.hash).toBe("/tasks");
  expect(document.querySelector('.seg button[aria-pressed="true"]')?.textContent).toBe("List");
  expect(document.querySelector('.rail button[aria-label="Expand sidebar"]')?.getAttribute("aria-expanded")).toBe("false");
});
