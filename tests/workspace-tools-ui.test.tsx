// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ApiError } from "../client/src/lib/api.js";
import WorkspaceToolsOverlay from "../client/src/features/workspace-tools/workspace-tools-overlay.js";
import { WorkspaceUtilityBar } from "../client/src/features/workspace-tools/workspace-tools-trigger.js";
import { useWorkspaceToolsController, type FileLinkFallbackReason } from "../client/src/features/workspace-tools/use-workspace-tools-controller.js";
import type {
  WorkspaceFileReadResponseDto,
  WorkspaceGitDiffResponseDto,
  WorkspaceToolsStatusDto,
  WorkspaceTreeResponseDto,
} from "../shared/dto/workspace-tools.js";
import type { FileLinkInfo } from "../client/src/views/detail/sheet/renderers/file-link.js";

const apiMocks = vi.hoisted(() => ({
  fetchWorkspaceStatus: vi.fn(),
  fetchWorkspaceTree: vi.fn(),
  fetchWorkspaceFile: vi.fn(),
  saveWorkspaceFile: vi.fn(),
  fetchWorkspaceGitDiff: vi.fn(),
}));

vi.mock("../client/src/features/workspace-tools/api.js", () => apiMocks);

let root: Root | null = null;

afterEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root?.unmount();
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.clearAllMocks();
});

function mount(node: ReactElement): HTMLDivElement {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  root?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function editCodeMirror(host: HTMLElement, nextText: string): EditorView {
  const editorEl = host.querySelector(".cm-editor");
  if (!editorEl) throw new Error("CodeMirror .cm-editor not found");
  const view = EditorView.findFromDOM(editorEl as HTMLElement);
  if (!view) throw new Error("CodeMirror EditorView not found");
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: nextText },
    });
  });
  return view;
}

function findButton(host: HTMLElement, label: string): HTMLButtonElement {
  const btn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent?.includes(label),
  );
  if (!btn) throw new Error(`Button containing "${label}" not found`);
  return btn;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleStatus: WorkspaceToolsStatusDto = {
  taskId: "tsk_1",
  stageRunId: "run_1",
  workspaceId: "ws_1",
  connectionName: "Mac 本机",
  cwdDisplay: "folio",
  rootPath: "/repo/wt1",
  isGit: true,
  isWorktree: true,
  branch: "feat/b2-t6",
  baseRef: "main",
  isDirty: true,
  aheadBehind: { ahead: 1, behind: 0 },
  worktreeRelativeCwd: "",
  gitError: null,
};

const sampleTree: WorkspaceTreeResponseDto = {
  stageRunId: "run_1",
  path: ".",
  ignoredHiddenCount: 2,
  entries: [
    { name: "src", path: "src", kind: "directory", size: 0, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
    { name: "README.md", path: "README.md", kind: "file", size: 42, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
  ],
};

const sampleDiff: WorkspaceGitDiffResponseDto = {
  stageRunId: "run_1",
  status: sampleStatus,
  mode: "uncommitted",
  ignoreWhitespace: false,
  diffTooLarge: false,
  errorCode: null,
  errorMessage: null,
  files: [
    {
      path: "README.md",
      workspaceRelativePath: "README.md",
      openable: true,
      isNew: false,
      isDeleted: false,
      additions: 2,
      deletions: 1,
      status: "ok",
      hunks: [
        {
          oldStart: 1,
          oldCount: 1,
          newStart: 1,
          newCount: 2,
          lines: [
            { type: "header", content: "@@ -1,1 +1,2 @@" },
            { type: "remove", content: "old" },
            { type: "add", content: "new 1" },
            { type: "add", content: "new 2" },
          ],
        },
      ],
    },
    {
      path: "../outside.txt",
      workspaceRelativePath: null,
      openable: false,
      isNew: false,
      isDeleted: false,
      additions: 1,
      deletions: 0,
      status: "ok",
      hunks: [],
    },
  ],
};

const sampleFile: WorkspaceFileReadResponseDto = {
  stageRunId: "run_1",
  path: "README.md",
  kind: "text",
  editable: true,
  nonEditableReason: null,
  lineEnding: "crlf",
  size: 16,
  mime: "text/markdown",
  modifiedAt: "2026-12-31T10:00:00.000Z",
  revision: "rev_1",
  content: "line1\r\nline2\r\n",
  maxPreviewBytes: 512 * 1024,
};

describe("workspace tools UI (happy-dom)", () => {
  it("renders files & read-only diff (zero commit UI per D1=o2) and supports diff-to-code jump", async () => {
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    apiMocks.fetchWorkspaceTree.mockResolvedValue(sampleTree);
    apiMocks.fetchWorkspaceGitDiff.mockResolvedValue(sampleDiff);
    apiMocks.fetchWorkspaceFile.mockResolvedValue(sampleFile);

    const onClose = vi.fn();
    const host = mount(createElement(WorkspaceToolsOverlay, {
      taskId: "tsk_1",
      stageRunId: "run_1",
      connectionName: "Mac 本机",
      initialTab: "diff",
      openRequest: null,
      cachedStatus: null,
      onStatusLoaded: vi.fn(),
      onClose,
    }));
    await flush();

    // D1=o2: ZERO commit box, textarea, or commit button
    expect(host.textContent).not.toContain("全部暂存并本地提交");
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.textContent).toContain("README.md");
    expect(host.textContent).toContain("位于当前子目录外");

    // Click "在代码中打开" jumps to files tab and opens README.md
    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("在代码中打开"));
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
    });
    await flush();
    expect(apiMocks.fetchWorkspaceFile).toHaveBeenCalledWith("tsk_1", { path: "README.md", runId: "run_1" });
    expect(host.textContent).toContain("已定位到 L1 · 来自变更视图");
  });

  it("handles binary guard, CRLF save bytes, 409 conflict draft preservation, and A10 504 reload verification (B6)", async () => {
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    apiMocks.fetchWorkspaceTree.mockResolvedValue(sampleTree);
    apiMocks.fetchWorkspaceGitDiff.mockResolvedValue(sampleDiff);
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce({
      ...sampleFile,
      path: "logo.png",
      kind: "image",
      editable: false,
      nonEditableReason: "image",
      content: null,
    });

    const host = mount(createElement(WorkspaceToolsOverlay, {
      taskId: "tsk_1",
      stageRunId: "run_1",
      connectionName: "Mac 本机",
      initialTab: "files",
      openRequest: { path: "logo.png", lineStart: null, lineEnd: null, source: "assistant", tick: 1 },
      cachedStatus: sampleStatus,
      onStatusLoaded: vi.fn(),
      onClose: vi.fn(),
    }));
    await flush();
    expect(host.textContent).toContain("图片文件暂不支持在代码视图中编辑");
    expect(host.querySelector(".cm-editor")).toBeNull();

    // Open CRLF file README.md
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce(sampleFile);
    const treeBtn = [...host.querySelectorAll<HTMLButtonElement>("button[role='treeitem']")].find((b) =>
      b.textContent?.includes("README.md"),
    );
    expect(treeBtn).toBeTruthy();
    await act(async () => { treeBtn!.click(); });
    await flush();

    // Enter edit mode and dispatch a real CodeMirror edit with LF newlines
    await act(async () => { findButton(host, "编辑").click(); });
    const editedDoc = "line1\npasted_a\npasted_b\nline2\n";
    const expectedCrlf = "line1\r\npasted_a\r\npasted_b\r\nline2\r\n";
    const view = editCodeMirror(host, editedDoc);
    expect(findButton(host, "保存").disabled).toBe(false);

    // 1) 409 file_conflict preserves draft and shows Copy Draft + Reload Remote
    apiMocks.saveWorkspaceFile.mockRejectedValueOnce(new ApiError(409, "file_conflict", "远端文件已变更"));
    await act(async () => { findButton(host, "保存").click(); });
    await flush();
    expect(apiMocks.saveWorkspaceFile).toHaveBeenCalledWith("tsk_1", {
      path: "README.md",
      content: expectedCrlf,
      expectedModifiedAt: sampleFile.modifiedAt,
      expectedRevision: sampleFile.revision,
      expectedRunId: "run_1",
    });
    expect(view.state.doc.toString()).toBe(editedDoc);
    expect(host.textContent).toContain("409 外部修改冲突");
    expect(host.textContent).toContain("复制我的草稿");
    expect(host.textContent).toContain("重载远端最新");

    // 2) A10 504 write_outcome_unknown -> Reload to verify (mismatch -> transitions to conflict preserving draft)
    apiMocks.saveWorkspaceFile.mockRejectedValueOnce(new ApiError(504, "write_outcome_unknown", "保存结果未知"));
    await act(async () => { findButton(host, "保存").click(); });
    await flush();
    expect(host.textContent).toContain("保存结果未知");
    expect(view.state.doc.toString()).toBe(editedDoc);

    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce({
      ...sampleFile,
      content: "different remote content\r\n",
      revision: "rev_other",
    });
    await act(async () => { findButton(host, "重新读取核对").click(); });
    await flush();
    expect(host.textContent).toContain("409 外部修改冲突");
    expect(host.textContent).toContain("重载远端最新");
    expect(view.state.doc.toString()).toBe(editedDoc);

    // 3) A10 504 write_outcome_unknown -> Reload to verify (match -> marks saved & clears alert)
    apiMocks.saveWorkspaceFile.mockRejectedValueOnce(new ApiError(504, "write_outcome_unknown", "保存结果未知"));
    await act(async () => { findButton(host, "保存").click(); });
    await flush();
    expect(host.textContent).toContain("保存结果未知");

    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce({
      ...sampleFile,
      content: expectedCrlf,
      revision: "rev_landed",
      modifiedAt: "2026-12-31T10:02:00.000Z",
    });
    await act(async () => { findButton(host, "重新读取核对").click(); });
    await flush();
    expect(host.querySelector(".ws-tools-inline-banner")).toBeNull();
    expect(findButton(host, "保存").disabled).toBe(true);

    // 4) Subsequent successful CRLF save uses the updated revision and writes \r\n bytes
    const secondEdit = "line1\nfinal\n";
    editCodeMirror(host, secondEdit);
    apiMocks.saveWorkspaceFile.mockResolvedValueOnce({
      status: "written",
      modifiedAt: "2026-12-31T10:03:00.000Z",
      size: 14,
      revision: "rev_final",
    });
    await act(async () => { findButton(host, "保存").click(); });
    await flush();
    expect(apiMocks.saveWorkspaceFile).toHaveBeenLastCalledWith("tsk_1", {
      path: "README.md",
      content: "line1\r\nfinal\r\n",
      expectedModifiedAt: "2026-12-31T10:02:00.000Z",
      expectedRevision: "rev_landed",
      expectedRunId: "run_1",
    });
    expect(findButton(host, "保存").disabled).toBe(true);
  });

  it("shows inline discard confirmation on dirty Esc, file switch, and tab switch (B6)", async () => {
    const secondFile: WorkspaceFileReadResponseDto = {
      ...sampleFile,
      path: "notes.txt",
      lineEnding: "lf",
      content: "hello\n",
      revision: "rev_notes",
    };
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    apiMocks.fetchWorkspaceTree.mockResolvedValue({
      ...sampleTree,
      entries: [
        { name: "README.md", path: "README.md", kind: "file", size: 16, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
        { name: "notes.txt", path: "notes.txt", kind: "file", size: 6, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
      ],
    });
    apiMocks.fetchWorkspaceGitDiff.mockResolvedValue(sampleDiff);
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce(sampleFile);

    const onClose = vi.fn();
    const host = mount(createElement(WorkspaceToolsOverlay, {
      taskId: "tsk_1",
      stageRunId: "run_1",
      connectionName: "Mac 本机",
      initialTab: "files",
      openRequest: { path: "README.md", lineStart: null, lineEnd: null, source: "assistant", tick: 1 },
      cachedStatus: sampleStatus,
      onStatusLoaded: vi.fn(),
      onClose,
    }));
    await flush();

    await act(async () => { findButton(host, "编辑").click(); });
    editCodeMirror(host, "dirty draft\n");

    // Esc while dirty -> shows inline discard bar, does not close
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector(".ws-tools-discard-bar")).not.toBeNull();
    await act(async () => { findButton(host, "继续编辑").click(); });
    expect(host.querySelector(".ws-tools-discard-bar")).toBeNull();

    // Switching file while dirty -> shows discard bar, loads target only after confirm
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce(secondFile);
    const notesBtn = [...host.querySelectorAll<HTMLButtonElement>("button[role='treeitem']")].find((b) =>
      b.textContent?.includes("notes.txt"),
    );
    await act(async () => { notesBtn!.click(); });
    expect(host.querySelector(".ws-tools-discard-bar")).not.toBeNull();
    expect(apiMocks.fetchWorkspaceFile).toHaveBeenCalledTimes(1);
    await act(async () => { findButton(host, "放弃修改").click(); });
    await flush();
    expect(apiMocks.fetchWorkspaceFile).toHaveBeenCalledWith("tsk_1", { path: "notes.txt", runId: "run_1" });

    // Switching tab while dirty -> shows discard bar, switches to diff tab on confirm
    await act(async () => { findButton(host, "编辑").click(); });
    editCodeMirror(host, "dirty notes\n");
    const diffTab = host.querySelectorAll<HTMLButtonElement>("button[role='tab']")[1]!;
    await act(async () => { diffTab.click(); });
    expect(host.querySelector(".ws-tools-discard-bar")).not.toBeNull();
    expect(diffTab.getAttribute("aria-selected")).toBe("false");
    await act(async () => { findButton(host, "放弃修改").click(); });
    await flush();
    expect(diffTab.getAttribute("aria-selected")).toBe("true");
  });

  it("guards in-flight saves against file switch corruption and handles null post-write revision (B2)", async () => {
    const fileB: WorkspaceFileReadResponseDto = {
      ...sampleFile,
      path: "other.ts",
      lineEnding: "lf",
      content: "export const b = 2;\n",
      revision: "rev_b",
    };
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    apiMocks.fetchWorkspaceTree.mockResolvedValue({
      ...sampleTree,
      entries: [
        { name: "README.md", path: "README.md", kind: "file", size: 16, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
        { name: "other.ts", path: "other.ts", kind: "file", size: 20, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false },
      ],
    });
    apiMocks.fetchWorkspaceGitDiff.mockResolvedValue(sampleDiff);
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce(sampleFile);

    const host = mount(createElement(WorkspaceToolsOverlay, {
      taskId: "tsk_1",
      stageRunId: "run_1",
      connectionName: "Mac 本机",
      initialTab: "files",
      openRequest: { path: "README.md", lineStart: null, lineEnd: null, source: "assistant", tick: 1 },
      cachedStatus: sampleStatus,
      onStatusLoaded: vi.fn(),
      onClose: vi.fn(),
    }));
    await flush();

    // Start saving file A (in-flight deferred)
    const pendingSaveA = deferred<{ status: "written"; modifiedAt: string; size: number; revision: string | null }>();
    apiMocks.saveWorkspaceFile.mockReturnValueOnce(pendingSaveA.promise);
    await act(async () => { findButton(host, "编辑").click(); });
    editCodeMirror(host, "file A edited\n");
    await act(async () => { findButton(host, "保存").click(); });

    // Switch to file B while A's save is still in flight
    apiMocks.fetchWorkspaceFile.mockResolvedValueOnce(fileB);
    const otherBtn = [...host.querySelectorAll<HTMLButtonElement>("button[role='treeitem']")].find((b) =>
      b.textContent?.includes("other.ts"),
    );
    await act(async () => { otherBtn!.click(); });
    await act(async () => { findButton(host, "放弃修改").click(); });
    await flush();

    // Now A's stale save resolves -> MUST NOT overwrite B's content or show alerts on B
    await act(async () => {
      pendingSaveA.resolve({
        status: "written",
        modifiedAt: "2026-12-31T10:05:00.000Z",
        size: 14,
        revision: "rev_a2",
      });
    });
    await flush();
    const viewB = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    expect(viewB.state.doc.toString()).toBe("export const b = 2;\n");
    expect(host.querySelector(".ws-tools-inline-banner")).toBeNull();

    // Save B with server returning revision: null -> MUST NOT keep stale rev_b, drops to read-only missing_revision
    apiMocks.saveWorkspaceFile.mockResolvedValueOnce({
      status: "written",
      modifiedAt: "2026-12-31T10:06:00.000Z",
      size: 22,
      revision: null,
    });
    await act(async () => { findButton(host, "编辑").click(); });
    editCodeMirror(host, "export const b = 3;\n");
    await act(async () => { findButton(host, "保存").click(); });
    await flush();
    expect(host.textContent).toContain("宿主机未返回文件修订号，已切换只读以防并发覆盖。");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("编辑"))).toBe(false);
  });

  it("surfaces initial diff failure without faking clean state and blocks stale tree subdir pollution (B5)", async () => {
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    apiMocks.fetchWorkspaceGitDiff.mockRejectedValueOnce(new ApiError(503, "not_live", "宿主机离线"));

    const staleSubdir = deferred<WorkspaceTreeResponseDto>();
    apiMocks.fetchWorkspaceTree.mockImplementation((_taskId: string, opts?: { path?: string; showIgnored?: boolean }) => {
      if (opts?.path === "src" && !opts.showIgnored) return staleSubdir.promise;
      if (opts?.path === "src" && opts.showIgnored) {
        return Promise.resolve({
          stageRunId: "run_1",
          path: "src",
          ignoredHiddenCount: 0,
          entries: [{ name: "fresh.ts", path: "src/fresh.ts", kind: "file", size: 10, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false }],
        });
      }
      return Promise.resolve(sampleTree);
    });

    const host = mount(createElement(WorkspaceToolsOverlay, {
      taskId: "tsk_1",
      stageRunId: "run_1",
      connectionName: "Mac 本机",
      initialTab: "files",
      openRequest: null,
      cachedStatus: null,
      onStatusLoaded: vi.fn(),
      onClose: vi.fn(),
    }));
    await flush();

    // Expand `src` (in-flight with showIgnored=false), then toggle showIgnored before it resolves
    const srcBtn = [...host.querySelectorAll<HTMLButtonElement>("button[role='treeitem']")].find((b) =>
      b.textContent?.includes("src"),
    );
    await act(async () => { srcBtn!.click(); });
    const ignoredBtn = host.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    await act(async () => { ignoredBtn.click(); });
    await flush();

    // Stale `src` response resolves after epoch bump -> must NOT pollute nodesByDir
    await act(async () => {
      staleSubdir.resolve({
        stageRunId: "run_1",
        path: "src",
        ignoredHiddenCount: 0,
        entries: [{ name: "stale.ts", path: "src/stale.ts", kind: "file", size: 10, modifiedAt: "2026-12-31T00:00:00.000Z", ignored: false }],
      });
    });
    await flush();

    // Expand `src` again -> must fetch fresh (showIgnored=true), never display stale.ts
    const srcBtn2 = [...host.querySelectorAll<HTMLButtonElement>("button[role='treeitem']")].find((b) =>
      b.textContent?.includes("src"),
    );
    await act(async () => { srcBtn2!.click(); });
    await flush();
    expect(host.textContent).toContain("fresh.ts");
    expect(host.textContent).not.toContain("stale.ts");

    // Switch to Diff tab -> initial diff error must be displayed with Retry button, NOT fake clean empty state
    const diffTab = host.querySelectorAll<HTMLButtonElement>("button[role='tab']")[1]!;
    await act(async () => { diffTab.click(); });
    await flush();
    expect(host.textContent).toContain("宿主机离线");
    expect(host.textContent).toContain("重试");
    expect(host.textContent).not.toContain("当前对比范围内没有变更文件");

    // Clicking Retry recovers cleanly
    apiMocks.fetchWorkspaceGitDiff.mockResolvedValueOnce(sampleDiff);
    await act(async () => { findButton(host, "重试").click(); });
    await flush();
    expect(host.textContent).toContain("README.md");
  });

  it("hides workspace tools button when canOpenWorkspaceTools is false (Webhook zero-residue)", () => {
    const host = mount(createElement(WorkspaceUtilityBar, {
      workspace: {
        url: "https://app.paseo.sh/ws/1",
        workspaceId: "ws_1",
        connectionId: "con_1",
        connectionName: "Mac",
        stageRunId: "run_1",
      },
      historicalAgent: null,
      historicalCaption: "",
      timeoutActive: false,
      canOpenWorkspaceTools: false,
      showCloseButton: false,
      closeDisabled: false,
      closeRef: { current: null },
      onOpenWorkspaceTools: vi.fn(),
      onCloseDraft: vi.fn(),
    }));
    expect(host.textContent).not.toContain("工作区文件与变更");
  });

  it("routes T1 assistant file links directly to overlay or falls back with honest reasons (A5)", async () => {
    apiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
    let captured!: ReturnType<typeof useWorkspaceToolsController>;
    function Harness() {
      captured = useWorkspaceToolsController({
        taskId: "tsk_1",
        workspace: {
          url: "https://app.paseo.sh/ws/1",
          workspaceId: "ws_1",
          connectionId: "con_1",
          connectionName: "Mac",
          stageRunId: "run_1",
        },
        canOpen: true,
        isWebhook: false,
      });
      return null;
    }
    mount(createElement(Harness));

    const fallbacks: FileLinkFallbackReason[] = [];
    const link = (p: string, lineStart: number | null = 10): FileLinkInfo => ({
      raw: p,
      path: p,
      filename: p.split("/").pop() ?? p,
      extension: "ts",
      lineStart,
      lineEnd: lineStart,
    });

    // Relative path opens immediately
    act(() => { captured.openFileLink(link("src/index.ts", 42), (r) => fallbacks.push(r)); });
    expect(captured.open).toBe(true);
    expect(captured.openRequest?.path).toBe("src/index.ts");
    expect(captured.openRequest?.lineStart).toBe(42);
    expect(fallbacks).toEqual([]);

    // Absolute path inside rootPath opens after status fetch
    act(() => { captured.closeOverlay(); });
    expect(captured.openRequest).toBeNull();
    // B5: Manual reopen after closing does not replay stale file link
    act(() => { captured.openOverlay("files"); });
    expect(captured.open).toBe(true);
    expect(captured.openRequest).toBeNull();
    act(() => { captured.closeOverlay(); });
    act(() => { captured.openFileLink(link("/repo/wt1/src/a.ts", 5), (r) => fallbacks.push(r)); });
    await flush();
    expect(captured.open).toBe(true);
    expect(captured.openRequest?.path).toBe("src/a.ts");

    // Outside workspace -> falls back with outside_workspace
    act(() => { captured.closeOverlay(); });
    act(() => { captured.openFileLink(link("/etc/hosts", null), (r) => fallbacks.push(r)); });
    await flush();
    expect(captured.open).toBe(false);
    expect(fallbacks).toEqual(["outside_workspace"]);

    // .git path -> falls back with git_dir
    act(() => { captured.openFileLink(link(".GIT/config", null), (r) => fallbacks.push(r)); });
    expect(fallbacks).toEqual(["outside_workspace", "git_dir"]);
  });
});
