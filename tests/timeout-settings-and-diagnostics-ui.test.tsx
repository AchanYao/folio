// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StageTimeoutDiagnosticResponseDto } from "@shared/stage-timeout";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language";
import { TimeoutSettingsSection } from "../client/src/features/settings/timeout-settings";
import { TimeoutDiagnostics } from "../client/src/views/detail/timeout-diagnostics";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

it("renders the slimmed stage timeout settings section and saves only defaultTimeoutSeconds and version", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url === "/api/settings/timeout" && method === "GET") {
      return Response.json({ defaultTimeoutSeconds: 3600, version: 2, updatedAt: "2026-12-25T00:00:00.000Z" });
    }
    if (url === "/api/settings/timeout" && method === "PATCH") {
      return Response.json({ defaultTimeoutSeconds: 1800, version: 3, updatedAt: "2026-12-25T01:00:00.000Z" });
    }
    return Response.json({}, { status: 404 });
  }));

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutSettingsSection onExpired={() => undefined} />
      </LanguageProvider>,
    );
  });
  await flush();

  expect(container!.querySelector("h3")?.textContent).toBe("Stage timeouts");
  expect(container!.querySelector('select[name="triageEnabled"]')).toBeNull();
  expect(container!.querySelector('textarea[name="triagePromptTemplate"]')).toBeNull();

  const input = container!.querySelector('input[name="defaultTimeoutAmount"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "30");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const form = container!.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();

  const patchCall = calls.find((call) => call.method === "PATCH");
  expect(patchCall).toBeTruthy();
  expect(JSON.parse(patchCall!.body!)).toEqual({ defaultTimeoutSeconds: 1800, version: 2 });
});

it("loads inline diagnostics once, renders tool summary, expands details, and supports manual refresh", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  let fetchCount = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    fetchCount += 1;
    const payload: StageTimeoutDiagnosticResponseDto = {
      available: true,
      reason: null,
      diagnostic: {
        capturedAt: "2026-12-25T05:00:00.000Z",
        agentStatus: "running",
        activeTurnId: "trn_1",
        activeTurnStartedAt: "2026-12-25T04:10:00.000Z",
        elapsedSeconds: 3600,
        agentUpdatedAt: "2026-12-25T04:59:00.000Z",
        pendingPermissionCount: 0,
        toolCalls: [
          { kind: "shell", name: "run_command", status: "running", startedAt: "2026-12-25T04:58:00.000Z", summary: `npm test #${fetchCount}` },
        ],
        assistantSnippets: [
          { text: "Running final suite", at: "2026-12-25T04:59:00.000Z" },
        ],
      },
    };
    return Response.json(payload);
  }));

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_1" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();

  expect(fetchCount).toBe(1);
  expect(container!.textContent).toContain("shell · run_command");
  expect(container!.textContent).toContain("npm test #1");
  expect(container!.textContent).toContain("Running final suite");

  // Re-rendering with the same key must NOT re-fetch.
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_1" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(fetchCount).toBe(1);

  const refreshBtn = container!.querySelector(".timeout-diag-refresh") as HTMLButtonElement;
  await act(async () => {
    refreshBtn.click();
  });
  await flush();
  expect(fetchCount).toBe(2);
  expect(container!.textContent).toContain("npm test #2");
});

it("shows honest empty state and graceful offline fallback", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    available: true,
    reason: null,
    diagnostic: {
      capturedAt: "2026-12-25T05:00:00.000Z",
      agentStatus: "running",
      activeTurnId: null,
      activeTurnStartedAt: null,
      elapsedSeconds: 3600,
      agentUpdatedAt: "2026-12-25T04:01:00.000Z",
      pendingPermissionCount: 0,
      toolCalls: [],
      assistantSnippets: [],
    },
  } satisfies StageTimeoutDiagnosticResponseDto)));

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_empty" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(container!.textContent).toContain("暂无最近工具调用或进展记录");
  expect(container!.textContent).toContain("最近活动");

  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    available: false,
    reason: "connection_offline",
    diagnostic: null,
  } satisfies StageTimeoutDiagnosticResponseDto)));
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_off" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(container!.textContent).toContain("宿主机当前不在线");
  expect(container!.querySelector(".timeout-diag-disclosure .ui-disclosure-meta")).toBeNull();
  expect(container!.querySelector(".timeout-diag-retry")).not.toBeNull();

  // Unknown unavailable reason and malformed diagnostic payload fall back cleanly to error state.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    available: false,
    reason: "unexpected_future_reason",
    diagnostic: null,
  })));
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_bad_reason" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(container!.textContent).toContain("读取运行诊断失败");

  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    available: true,
    reason: null,
    diagnostic: { agentStatus: "running", toolCalls: "not-an-array", assistantSnippets: [] },
  })));
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <TimeoutDiagnostics taskId="tsk_bad_diag" stageId="tstg_1" runId="run_1" escalatedAt="2026-12-25T05:00:00.000Z" />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(container!.textContent).toContain("读取运行诊断失败");
});
