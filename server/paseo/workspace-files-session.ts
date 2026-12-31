import path from "node:path";
import type { FileVersion } from "@getpaseo/protocol/messages";
import {
  MAX_WORKSPACE_EDIT_BYTES,
  MAX_WORKSPACE_PREVIEW_BYTES,
  type WorkspaceDiffFileDto,
  type WorkspaceFileConflictVersionDto,
  type WorkspaceFileNonEditableReason,
  type WorkspaceFileReadResponseDto,
  type WorkspaceFileWriteResponseDto,
  type WorkspaceGitDiffResponseDto,
  type WorkspaceToolsDiffMode,
  type WorkspaceToolsStatusDto,
  type WorkspaceTreeEntryDto,
  type WorkspaceTreeResponseDto,
} from "@shared/dto/workspace-tools.js";
import {
  detectTextLineEnding,
  isDefaultIgnoredWorkspaceEntry,
  isHiddenGitSegment,
  mapDiffPathToWorkspaceRelative,
} from "@shared/workspace-paths.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { HttpError, httpError } from "../errors.js";
import type { CapturedControlSession } from "./workspace-ops.js";

const READ_RPC_TIMEOUT_MS = 15_000;
const WRITE_RPC_TIMEOUT_MS = 20_000;
const TOO_LARGE_RE = /file is too large to display|too large|exceeds.*size/i;
const OUTSIDE_WORKSPACE_RE = /access outside of workspace|outside.*workspace|path traversal|escapes?.*workspace/i;
const NOT_FOUND_RE = /\bENOENT\b|no such file|not found|does not exist/i;
const BINARY_RE = /\bbinary\b|not.*utf-?8|invalid.*utf-?8/i;

export type WorkspaceStatusMeta = {
  taskId: string;
  stageRunId: string;
  workspaceId: string | null;
  connectionName: string;
  workspaceKind: string | null;
};

export function withWorkspaceTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(label), { code: "TIMEOUT" })), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? "error");
}

function mapReadError(session: CapturedControlSession, error: unknown): never {
  if (error instanceof HttpError) throw error;
  const raw = errorMessageOf(error);
  const safe = session.redact(raw);
  if (OUTSIDE_WORKSPACE_RE.test(raw)) {
    throw httpError(400, "bad_path", "workspace_tools.bad_path");
  }
  if (NOT_FOUND_RE.test(raw)) {
    throw httpError(404, "file_not_found", "workspace_tools.file_not_found");
  }
  if (!session.isValid() || commandFailureKind(error) === "not_sent") {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  throw httpError(502, "workspace_read_failed", "workspace_tools.read_failed", { detail: safe });
}

function sanitizeConflictVersion(session: CapturedControlSession, version: FileVersion): WorkspaceFileConflictVersionDto {
  if (version.status === "missing") {
    return { status: "missing", path: version.path };
  }
  if (version.status === "error") {
    return { status: "error", path: version.path, error: session.redact(version.error) };
  }
  return {
    status: "ready",
    path: version.path,
    size: version.size,
    modifiedAt: version.modifiedAt,
    ...(version.revision ? { revision: version.revision } : {}),
    ...(version.kind ? { kind: version.kind } : {}),
    ...(version.mimeType ? { mimeType: version.mimeType } : {}),
  };
}

function cwdDisplayName(root: string, redactedRoot: string): string {
  const cleaned = root.replace(/[\\/]+$/, "");
  const base = path.posix.basename(cleaned.replace(/\\/g, "/"));
  if (base && base !== "/" && !/^[A-Za-z]:$/.test(base)) {
    return sessionSafeLeaf(base, redactedRoot);
  }
  return redactedRoot;
}

function sessionSafeLeaf(leaf: string, redactedRoot: string): string {
  const cleanRedacted = redactedRoot.replace(/[\\/]+$/, "");
  const redactedBase = path.posix.basename(cleanRedacted.replace(/\\/g, "/"));
  return redactedBase || leaf;
}

function compareTreeEntries(a: WorkspaceTreeEntryDto, b: WorkspaceTreeEntryDto): number {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  const lowerA = a.name.toLowerCase();
  const lowerB = b.name.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export async function readWorkspaceTree(
  session: CapturedControlSession,
  root: string,
  relPath: string,
  showIgnored: boolean,
  stageRunId: string,
): Promise<WorkspaceTreeResponseDto> {
  if (!session.isValid() || !session.access.listDirectory) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let dir;
  try {
    dir = await withWorkspaceTimeout(
      session.access.listDirectory(root, relPath),
      READ_RPC_TIMEOUT_MS,
      "workspace_tree_timeout",
    );
  } catch (error) {
    mapReadError(session, error);
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const entries: WorkspaceTreeEntryDto[] = [];
  let ignoredHiddenCount = 0;
  for (const item of dir.entries ?? []) {
    if (isHiddenGitSegment(item.name)) continue;
    const ignored = isDefaultIgnoredWorkspaceEntry(item.name, item.kind);
    if (ignored && !showIgnored) {
      ignoredHiddenCount += 1;
      continue;
    }
    entries.push({
      name: item.name,
      path: item.path,
      kind: item.kind,
      size: item.size,
      modifiedAt: item.modifiedAt,
      ignored,
    });
  }
  entries.sort(compareTreeEntries);
  return {
    stageRunId,
    path: relPath,
    entries,
    ignoredHiddenCount,
  };
}

export async function readWorkspaceFile(
  session: CapturedControlSession,
  root: string,
  relPath: string,
  stageRunId: string,
  options: { demo: boolean },
): Promise<WorkspaceFileReadResponseDto> {
  if (!session.isValid() || !session.access.readFile) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let raw;
  try {
    raw = await withWorkspaceTimeout(
      session.access.readFile(root, relPath, undefined, MAX_WORKSPACE_PREVIEW_BYTES, READ_RPC_TIMEOUT_MS),
      READ_RPC_TIMEOUT_MS,
      "workspace_file_read_timeout",
    );
  } catch (error) {
    const msg = errorMessageOf(error);
    if (TOO_LARGE_RE.test(msg)) {
      if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
      return {
        stageRunId,
        path: relPath,
        kind: "too_large",
        editable: false,
        nonEditableReason: "too_large",
        lineEnding: null,
        size: MAX_WORKSPACE_PREVIEW_BYTES + 1,
        mime: "application/octet-stream",
        modifiedAt: "",
        revision: null,
        content: null,
        maxPreviewBytes: MAX_WORKSPACE_PREVIEW_BYTES,
      };
    }
    mapReadError(session, error);
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const revision = typeof raw.revision === "string" && raw.revision.trim() ? raw.revision : null;
  if (raw.kind === "binary" || raw.kind === "image") {
    return {
      stageRunId,
      path: raw.path || relPath,
      kind: raw.kind,
      editable: false,
      nonEditableReason: raw.kind,
      lineEnding: null,
      size: raw.size,
      mime: raw.mime,
      modifiedAt: raw.modifiedAt,
      revision,
      content: null,
      maxPreviewBytes: MAX_WORKSPACE_PREVIEW_BYTES,
    };
  }
  if (raw.size > MAX_WORKSPACE_PREVIEW_BYTES || raw.bytes.byteLength > MAX_WORKSPACE_PREVIEW_BYTES) {
    return {
      stageRunId,
      path: raw.path || relPath,
      kind: "too_large",
      editable: false,
      nonEditableReason: "too_large",
      lineEnding: null,
      size: raw.size,
      mime: raw.mime,
      modifiedAt: raw.modifiedAt,
      revision,
      content: null,
      maxPreviewBytes: MAX_WORKSPACE_PREVIEW_BYTES,
    };
  }
  let content: string;
  try {
    // A4: fatal UTF-8 decode preserving BOM for byte-identical roundtrips.
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.bytes);
  } catch {
    return {
      stageRunId,
      path: raw.path || relPath,
      kind: "binary",
      editable: false,
      nonEditableReason: "binary",
      lineEnding: null,
      size: raw.size,
      mime: raw.mime || "application/octet-stream",
      modifiedAt: raw.modifiedAt,
      revision,
      content: null,
      maxPreviewBytes: MAX_WORKSPACE_PREVIEW_BYTES,
    };
  }
  const lineEnding = detectTextLineEnding(content);
  let nonEditableReason: WorkspaceFileNonEditableReason | null = null;
  if (options.demo) nonEditableReason = "demo_readonly";
  else if (lineEnding === "mixed") nonEditableReason = "mixed_line_endings";
  else if (!revision) nonEditableReason = "missing_revision";

  return {
    stageRunId,
    path: raw.path || relPath,
    kind: "text",
    editable: nonEditableReason === null,
    nonEditableReason,
    lineEnding,
    size: raw.size,
    mime: raw.mime,
    modifiedAt: raw.modifiedAt,
    revision,
    content,
    maxPreviewBytes: MAX_WORKSPACE_PREVIEW_BYTES,
  };
}

export async function writeWorkspaceFile(
  session: CapturedControlSession,
  root: string,
  input: {
    path: string;
    content: string;
    expectedModifiedAt: string;
    expectedRevision: string;
  },
  stageRunId: string,
): Promise<WorkspaceFileWriteResponseDto> {
  if (Buffer.byteLength(input.content, "utf8") > MAX_WORKSPACE_EDIT_BYTES) {
    throw httpError(413, "too_large", "workspace_tools.too_large");
  }
  if (!session.isValid() || !session.access.writeFile) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let res;
  try {
    res = await withWorkspaceTimeout(
      session.access.writeFile({
        cwd: root,
        path: input.path,
        content: input.content,
        contentEncoding: "utf-8",
        expectedModifiedAt: input.expectedModifiedAt,
        expectedRevision: input.expectedRevision,
      }),
      WRITE_RPC_TIMEOUT_MS,
      "workspace_file_write_timeout",
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (commandFailureKind(error) === "not_sent") {
      throw httpError(409, "not_live", "workspace.host_offline");
    }
    throw httpError(504, "write_outcome_unknown", "workspace_tools.write_outcome_unknown");
  }
  if (res.status === "written") {
    if (!session.isValid()) {
      throw httpError(504, "write_outcome_unknown", "workspace_tools.write_outcome_unknown");
    }
    return {
      ok: true,
      stageRunId,
      path: input.path,
      modifiedAt: res.modifiedAt,
      revision: res.revision ?? null,
      size: res.size,
    };
  }
  if (res.status === "conflict") {
    const version = sanitizeConflictVersion(session, res.version);
    if (version.status === "missing") {
      throw httpError(409, "file_missing", "workspace_tools.file_missing", undefined, {
        details: { version },
      });
    }
    throw httpError(409, "file_conflict", "workspace_tools.file_conflict", undefined, {
      details: { version },
    });
  }
  const rawError = res.error || "write_failed";
  const safeError = session.redact(rawError);
  if (OUTSIDE_WORKSPACE_RE.test(rawError)) {
    throw httpError(400, "bad_path", "workspace_tools.bad_path");
  }
  if (TOO_LARGE_RE.test(rawError)) {
    throw httpError(413, "too_large", "workspace_tools.too_large");
  }
  if (BINARY_RE.test(rawError)) {
    throw httpError(422, "binary_not_editable", "workspace_tools.binary_not_editable");
  }
  if (NOT_FOUND_RE.test(rawError)) {
    throw httpError(409, "file_missing", "workspace_tools.file_missing");
  }
  throw httpError(409, "file_write_failed", "workspace_tools.write_failed", { detail: safeError });
}

export async function readWorkspaceGitStatus(
  session: CapturedControlSession,
  root: string,
  meta: WorkspaceStatusMeta,
): Promise<WorkspaceToolsStatusDto> {
  if (!session.isValid() || !session.access.getCheckoutStatus) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let raw;
  try {
    raw = await withWorkspaceTimeout(
      session.access.getCheckoutStatus(root),
      READ_RPC_TIMEOUT_MS,
      "workspace_status_timeout",
    );
  } catch (error) {
    mapReadError(session, error);
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const redactedRoot = session.redact(root);
  const exposeRootPath = redactedRoot === root;
  const worktreeRelativeCwdRaw = (raw as { worktreeRelativeCwd?: unknown }).worktreeRelativeCwd;
  const worktreeRelativeCwd = typeof worktreeRelativeCwdRaw === "string" ? worktreeRelativeCwdRaw : null;
  const isGit = raw.isGit === true;
  const isWorktree = meta.workspaceKind === "worktree" || (isGit && raw.isPaseoOwnedWorktree === true);
  return {
    taskId: meta.taskId,
    stageRunId: meta.stageRunId,
    workspaceId: meta.workspaceId,
    connectionName: meta.connectionName,
    cwdDisplay: cwdDisplayName(root, redactedRoot),
    ...(exposeRootPath ? { rootPath: redactedRoot } : {}),
    isGit,
    isWorktree,
    branch: isGit ? (raw.currentBranch ?? null) : null,
    baseRef: isGit ? (raw.baseRef ?? null) : null,
    isDirty: isGit ? raw.isDirty === true : false,
    aheadBehind: isGit && raw.aheadBehind
      ? { ahead: raw.aheadBehind.ahead, behind: raw.aheadBehind.behind }
      : null,
    worktreeRelativeCwd,
    gitError: raw.error ? session.redact(raw.error.message) : null,
  };
}

export async function readWorkspaceGitDiff(
  session: CapturedControlSession,
  root: string,
  meta: WorkspaceStatusMeta,
  options: { mode: WorkspaceToolsDiffMode; ignoreWhitespace: boolean },
): Promise<WorkspaceGitDiffResponseDto> {
  const status = await readWorkspaceGitStatus(session, root, meta);
  if (!status.isGit) {
    return {
      stageRunId: meta.stageRunId,
      status,
      mode: options.mode,
      ignoreWhitespace: options.ignoreWhitespace,
      diffTooLarge: false,
      errorCode: null,
      errorMessage: null,
      files: [],
    };
  }
  if (!session.isValid() || !session.access.getCheckoutDiff) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let raw;
  try {
    raw = await withWorkspaceTimeout(
      session.access.getCheckoutDiff(root, {
        mode: options.mode,
        ...(options.mode !== "uncommitted" && status.baseRef ? { baseRef: status.baseRef } : {}),
        ignoreWhitespace: options.ignoreWhitespace,
      }),
      READ_RPC_TIMEOUT_MS,
      "workspace_diff_timeout",
    );
  } catch (error) {
    mapReadError(session, error);
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const files: WorkspaceDiffFileDto[] = (raw.files ?? []).map((file) => {
    const mapped = mapDiffPathToWorkspaceRelative(file.path, status.worktreeRelativeCwd);
    return {
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      workspaceRelativePath: mapped.workspaceRelativePath,
      openable: mapped.openable && !file.isDeleted,
      isNew: file.isNew,
      isDeleted: file.isDeleted,
      additions: file.additions,
      deletions: file.deletions,
      status: file.status ?? "ok",
      // A8: strip DiffLine.tokens to reduce payload size; never redact diff content.
      hunks: (file.hunks ?? []).map((hunk) => ({
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        lines: (hunk.lines ?? []).map((line) => ({
          type: line.type,
          content: line.content,
        })),
      })),
    };
  });
  return {
    stageRunId: meta.stageRunId,
    status,
    mode: options.mode,
    ignoreWhitespace: options.ignoreWhitespace,
    diffTooLarge: raw.diffTooLarge === true,
    errorCode: raw.error?.code ?? null,
    errorMessage: raw.error ? session.redact(raw.error.message) : null,
    files,
  };
}
