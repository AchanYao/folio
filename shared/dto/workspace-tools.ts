export const MAX_WORKSPACE_PREVIEW_BYTES = 512 * 1024;
export const MAX_WORKSPACE_EDIT_BYTES = 512 * 1024;
export const MAX_WORKSPACE_PATH_LENGTH = 1024;

export const DEFAULT_IGNORED_WORKSPACE_DIRS = [
  "node_modules",
  "dist",
  "build",
  ".next",
  ".vite",
  "coverage",
  "__pycache__",
  ".turbo",
  ".cache",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".parcel-cache",
  "target",
] as const;

export type WorkspaceToolsDiffMode = "uncommitted" | "base" | "all";
export type WorkspaceFileKind = "text" | "binary" | "image" | "too_large";
export type WorkspaceFileLineEnding = "lf" | "crlf" | "mixed";
export type WorkspaceFileNonEditableReason =
  | "binary"
  | "image"
  | "too_large"
  | "mixed_line_endings"
  | "missing_revision"
  | "demo_readonly";

export type WorkspaceAheadBehindDto = {
  ahead: number;
  behind: number;
};

export type WorkspaceToolsStatusDto = {
  taskId: string;
  stageRunId: string;
  workspaceId: string | null;
  connectionName: string;
  cwdDisplay: string;
  /** Present only when redaction did not alter the authoritative root path (A5). */
  rootPath?: string;
  isGit: boolean;
  isWorktree: boolean;
  branch: string | null;
  baseRef: string | null;
  isDirty: boolean;
  aheadBehind: WorkspaceAheadBehindDto | null;
  worktreeRelativeCwd: string | null;
  gitError: string | null;
};

export type WorkspaceTreeEntryDto = {
  name: string;
  path: string;
  kind: "file" | "directory";
  size: number;
  modifiedAt: string;
  ignored: boolean;
};

export type WorkspaceTreeResponseDto = {
  stageRunId: string;
  path: string;
  entries: WorkspaceTreeEntryDto[];
  ignoredHiddenCount: number;
};

export type WorkspaceFileReadResponseDto = {
  stageRunId: string;
  path: string;
  kind: WorkspaceFileKind;
  editable: boolean;
  nonEditableReason: WorkspaceFileNonEditableReason | null;
  lineEnding: WorkspaceFileLineEnding | null;
  size: number;
  mime: string;
  modifiedAt: string;
  revision: string | null;
  content: string | null;
  maxPreviewBytes: number;
};

export type WorkspaceFileWriteRequestDto = {
  path: string;
  content: string;
  expectedModifiedAt: string;
  expectedRevision: string;
  expectedRunId: string;
};

export type WorkspaceFileConflictVersionDto =
  | {
      status: "ready";
      path: string;
      size: number;
      modifiedAt: string;
      revision?: string;
      kind?: "text" | "image" | "binary";
      mimeType?: string;
    }
  | {
      status: "missing";
      path: string;
    }
  | {
      status: "error";
      path: string;
      error: string;
    };

export type WorkspaceFileWriteResponseDto = {
  ok: true;
  stageRunId: string;
  path: string;
  modifiedAt: string;
  revision: string | null;
  size: number;
};

export type WorkspaceDiffLineDto = {
  type: "add" | "remove" | "context" | "header";
  content: string;
};

export type WorkspaceDiffHunkDto = {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: WorkspaceDiffLineDto[];
};

export type WorkspaceDiffFileDto = {
  path: string;
  oldPath?: string;
  workspaceRelativePath: string | null;
  openable: boolean;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  status: "ok" | "too_large" | "binary";
  hunks: WorkspaceDiffHunkDto[];
};

export type WorkspaceGitDiffResponseDto = {
  stageRunId: string;
  status: WorkspaceToolsStatusDto;
  mode: WorkspaceToolsDiffMode;
  ignoreWhitespace: boolean;
  diffTooLarge: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  files: WorkspaceDiffFileDto[];
};
