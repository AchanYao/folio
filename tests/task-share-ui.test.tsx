// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ShareView } from "../shared/share-link.js";
import { SHARE_POLL_MS, shareAudience } from "../client/src/lib/share-link.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto, StageRunDto } from "../shared/dto/workflow.js";

let root: Root | undefined;
const request = api.request.bind(api);

afterEach(() => {
  api.request = request;
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const view: ShareView = {
  expiresAt: "2099-01-01T00:00:00.000Z",
  includeComments: true,
  includeWorkflow: true,
  task: {
    title: "Visible title", status: "in_progress", workflowState: "running", updatedAt: "2026-12-07T00:00:00.000Z",
    completedAt: null, closedAt: null, currentStage: { position: 0, total: 1, name: "Build" },
  },
  stages: [{
    position: 0, name: "Build", status: "active", isCurrent: true, kind: "agent", autoAdvance: false, promptTemplate: "PROMPT_RAW",
    latestRun: { attempt: 1, status: "running", startedAt: "2026-12-07T00:00:00.000Z", finishedAt: null, updatedAt: "2026-12-07T00:00:00.000Z", wakeAt: null, deliverySummary: "NEW_DELIVERY" },
  }],
  comments: [{ actorType: "human", actorName: "Owner", body: "COMMENT_RAW", createdAt: "2026-12-07T01:00:00.000Z" }],
};

it("opens /share without a session and clears the page on 404", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share#fsh_fixture");
  let shareCalls = 0;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(String(url)).toBe("/api/share");
    expect(init?.credentials).toBe("omit");
    expect(new Headers(init?.headers).get("x-folio-share-token")).toBe("fsh_fixture");
    shareCalls += 1;
    if (shareCalls === 1) return Response.json(view);
    return Response.json({ error: { code: "not_found", message: "This share link is unavailable." } }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  expect(document.body.textContent).toContain("Visible title");
  expect(document.body.textContent).toContain("NEW_DELIVERY");
  expect(document.body.textContent).toContain("PROMPT_RAW");
  expect(document.body.textContent).toContain("COMMENT_RAW");
  expect(document.body.textContent).not.toContain("DESCRIPTION_LEAK");
  expect(window.location.pathname).toBe("/share");
  expect(fetch.mock.calls.some((call) => String(call[0]).includes("/api/auth/me"))).toBe(false);

  const refresh = [...document.querySelectorAll("button")].find((button) => button.textContent === "Refresh");
  await act(async () => { refresh!.click(); });
  expect(document.body.textContent).not.toContain("Visible title");
  expect(document.body.textContent).toContain("This share link is unavailable.");
  expect(window.location.pathname).toBe("/share");
});

it("guards tokenless /share: login without a session, then a concise share landing when signed in", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share");
  let signedIn = false;
  const requested: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    const pathname = new URL(url, window.location.origin).pathname;
    requested.push(pathname);
    if (pathname === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (pathname === "/api/auth/me") {
      return signedIn
        ? Response.json({ csrf: "csrf", humanName: "Owner", authRequired: true })
        : Response.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });
    }
    if (pathname === "/api/share") return Response.json({ error: { code: "not_found", message: "This share link is unavailable." } }, { status: 404 });
    return Response.json({ [pathname.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  await vi.waitFor(() => expect(document.querySelector(".login-card")).not.toBeNull());
  expect(document.body.textContent).not.toContain("This share link is unavailable.");
  expect(requested).not.toContain("/api/share");
  expect(window.location.pathname).toBe("/share");

  await act(async () => { root!.unmount(); });
  document.body.replaceChildren();
  signedIn = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  await vi.waitFor(() => expect(document.querySelector(".share-landing")).not.toBeNull());
  expect(document.body.textContent).toContain("Read-only share link");
  expect(document.body.textContent).toContain("#token");
  expect(document.body.textContent).not.toContain("This share link is unavailable.");
  expect(requested).not.toContain("/api/share");
  expect(window.location.pathname).toBe("/share");

  const back = [...document.querySelectorAll("button")].find((button) => button.textContent === "Back to deck")!;
  await act(async () => { back.click(); });
  await vi.waitFor(() => expect(document.querySelector(".deck-root")).not.toBeNull());
  expect(window.location.pathname).toBe("/");
});

it("drops an already expired payload instead of keeping it on screen", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share#fsh_fixture");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...view, expiresAt: "2000-01-01T00:00:00.000Z" })));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  expect(document.body.textContent).not.toContain("Visible title");
  expect(document.body.textContent).toContain("This share link is unavailable.");
});

it("hides share controls without a passphrase and shows the one-time link only once", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  const shares: Array<{ id: string; createdAt: string; expiresAt: string; includeComments: boolean; includeWorkflow: boolean; status: string }> = [];
  api.request = (async (path: string, init?: RequestInit) => {
    if (path === "/api/tasks/tsk_1") return detailBody();
    if (path === "/api/tasks/tsk_1/shares" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ preset: "1d", includeComments: true, includeWorkflow: false });
      shares.unshift({ id: "shr_once", createdAt: "2026-12-07T00:00:00.000Z", expiresAt: "2026-12-08T00:00:00.000Z", includeComments: true, includeWorkflow: false, status: "active" });
      return { share: { id: "shr_once", createdAt: "2026-12-07T00:00:00.000Z", expiresAt: "2026-12-08T00:00:00.000Z", includeComments: true, includeWorkflow: false, status: "active" }, token: "fsh_once" };
    }
    if (path === "/api/tasks/tsk_1/shares") return { shares };
    return detailBody();
  }) as typeof api.request;

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<LanguageProvider><TaskDetail {...detailProps()} /></LanguageProvider>); });
  expect(document.body.textContent).not.toContain("Share stage progress");

  root.unmount();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<LanguageProvider><TaskDetail {...detailProps()} authRequired /></LanguageProvider>); });
  const open = [...document.querySelectorAll("button")].find((button) => button.textContent === "Share stage progress");
  await act(async () => { open!.click(); });
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("not redacted");
  const form = document.querySelector<HTMLFormElement>(".share-form")!;
  const comments = form.querySelectorAll("input[type=checkbox]")[0] as HTMLInputElement;
  await act(async () => { comments.click(); });
  await act(async () => { form.requestSubmit(); });
  const secret = document.querySelector("[data-share-secret]")?.textContent ?? "";
  expect(secret).toContain("/share#fsh_once");
  expect(secret).not.toContain("?");
  await act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click(); });
  expect(document.querySelector("[data-share-secret]")).toBeNull();
  expect(document.body.textContent).not.toContain("fsh_once");
  const again = [...document.querySelectorAll("button")].find((button) => button.textContent === "Share stage progress");
  await act(async () => { again!.click(); });
  expect(document.body.textContent).not.toContain("fsh_once");
  expect(document.body.textContent).toContain("shr_once");
  expect(document.body.textContent).toContain(shareAudience(window.location.hostname) === "loopback"
    ? "Only this machine can open that address."
    : "The recipient must be able to reach that address.");
  expect(document.body.textContent).toContain(window.location.origin);
  for (const box of document.querySelectorAll<HTMLInputElement>(".share-form input[type=checkbox]")) expect(box.checked).toBe(false);
});

it("clears a not-yet-expired 30-day link when the clock reaches expiry and stops later requests", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const start = new Date("2026-12-07T00:00:00.000Z");
  vi.setSystemTime(start);
  const expiresAt = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share#fsh_month");
  const fetch = vi.fn(async () => Response.json({
    ...view,
    expiresAt,
    comments: [{ actorType: "human" as const, actorName: "Owner", body: "Keep until expiry", createdAt: start.toISOString() }],
  }));
  vi.stubGlobal("fetch", fetch);
  const realSet = window.setInterval.bind(window);
  const realClear = window.clearInterval.bind(window);
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((fn: TimerHandler, ms?: number) => {
    if (ms === SHARE_POLL_MS) {
      poll = () => { if (typeof fn === "function") fn(); };
      return 1 as unknown as ReturnType<typeof setInterval>;
    }
    return realSet(fn, ms);
  }) as typeof window.setInterval);
  vi.spyOn(window, "clearInterval").mockImplementation((id) => {
    if (id === 1) { poll = undefined; return; }
    realClear(id);
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  expect(document.body.textContent).toContain("Visible title");
  expect(document.body.textContent).toContain("Keep until expiry");
  await act(async () => { await vi.advanceTimersByTimeAsync(2_147_483_647); });
  expect(document.body.textContent).toContain("Visible title");
  await act(async () => { await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000); });
  expect(document.body.textContent).not.toContain("Visible title");
  expect(document.body.textContent).not.toContain("Keep until expiry");
  const calls = fetch.mock.calls.length;
  poll?.();
  expect(fetch.mock.calls.length).toBe(calls);
});

it("drops the previous task immediately when the fragment changes, and the old expiry does not clear the new one", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const start = new Date("2026-12-07T00:00:00.000Z");
  vi.setSystemTime(start);
  const pending = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("x-folio-share-token");
    if (token === "fsh_a") return Response.json(shareView("Task A", "Comment A", new Date(start.getTime() + 5_000).toISOString()));
    return pending.promise;
  });
  vi.stubGlobal("fetch", fetch);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share#fsh_a");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  expect(document.body.textContent).toContain("Task A");
  expect(document.body.textContent).toContain("Comment A");
  await act(async () => {
    window.history.replaceState(null, "", "/share#fsh_b");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(document.body.textContent).not.toContain("Task A");
  expect(document.body.textContent).not.toContain("Comment A");
  pending.resolve(Response.json(shareView("Task B", "Comment B", new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString())));
  await act(async () => {});
  expect(document.body.textContent).toContain("Task B");
  expect(document.body.textContent).toContain("Comment B");
  expect(document.body.textContent).not.toContain("Task A");
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(document.body.textContent).toContain("Task B");
  expect(document.body.textContent).not.toContain("This share link is unavailable.");
});

it("shows the start time of an open run and renders the delivery summary as safe Markdown", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  window.history.replaceState(null, "", "/share#fsh_run");
  const payload = shareView("Visible title", "COMMENT_RAW", "2099-01-01T00:00:00.000Z");
  payload.stages[0]!.latestRun = {
    attempt: 2, status: "waiting_human", startedAt: new Date().toISOString(), finishedAt: null,
    updatedAt: new Date().toISOString(), wakeAt: null,
    deliverySummary: "**Delivery emphasis** <img src=\"https://evil.example/a.png\" alt=\"pic\"> <script>nope</script>",
  };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<App />); });
  const page = document.querySelector(".share-page")!;
  expect(page.textContent).toContain("Needs human");
  expect(page.textContent).toContain("Just now");
  expect(page.querySelector(".activity-markdown strong")?.textContent).toBe("Delivery emphasis");
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector("script")).toBeNull();
  expect(page.textContent).toContain("pic");
  expect(page.textContent).toContain("nope");
});

function shareView(title: string, comment: string, expiresAt: string): ShareView {
  return {
    ...view,
    expiresAt,
    task: { ...view.task, title },
    comments: [{ actorType: "human", actorName: "Owner", body: comment, createdAt: "2026-12-07T01:00:00.000Z" }],
  };
}

function detailProps() {
  return { taskId: "tsk_1", projects: [], connections: [], revision: 0, onChanged: () => undefined, onClose: () => undefined, onOpenTask: () => undefined };
}

function detailBody() {
  const createdAt = "2026-12-07T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "Visible title", description: "DESCRIPTION_LEAK", status: "in_progress", priority: "none",
    completedAt: null, taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null, reviewerName: "", nextAction: "", acceptanceCriteria: "",
    createdAt, updatedAt: createdAt, templateId: null, currentStageId: null, currentRunId: null, workflowState: "idle",
    closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null,
    archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
  };
  const stage: TaskStageDto[] = [];
  const run: StageRunDto[] = [];
  return { task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: stage, runs: run, comments: [], attachments: [], links: [], currentWorkspace: null };
}
