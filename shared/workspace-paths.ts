import {
  DEFAULT_IGNORED_WORKSPACE_DIRS,
  MAX_WORKSPACE_PATH_LENGTH,
  type WorkspaceFileLineEnding,
} from "./dto/workspace-tools.js";

const DEFAULT_IGNORED_SET = new Set<string>(DEFAULT_IGNORED_WORKSPACE_DIRS);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

export type WorkspacePathValidationResult =
  | { ok: true; path: string }
  | { ok: false; reason: "invalid_type" | "too_long" | "control_char" | "backslash" | "absolute" | "drive" | "scheme" | "home" | "traversal" | "git_dir" | "empty_segment" | "root_forbidden" };

export function isHiddenGitSegment(segment: string): boolean {
  return segment.toLowerCase() === ".git";
}

export function isDefaultIgnoredWorkspaceEntry(name: string, kind: "file" | "directory"): boolean {
  return kind === "directory" && DEFAULT_IGNORED_SET.has(name);
}

/**
 * Validates a workspace-relative path without trimming leading/trailing whitespace (A7).
 * Rejects control characters, backslashes, absolute/drive/UNC/URL paths, home `~`/`~/`,
 * parent traversal (`..`), and case-insensitive `.git` segments.
 */
export function validateWorkspaceRelativePath(
  raw: unknown,
  options?: { allowRoot?: boolean },
): WorkspacePathValidationResult {
  const allowRoot = options?.allowRoot === true;
  if (typeof raw !== "string") return { ok: false, reason: "invalid_type" };
  if (raw.length > MAX_WORKSPACE_PATH_LENGTH) return { ok: false, reason: "too_long" };
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return { ok: false, reason: "control_char" };
  }
  if (raw.includes("\\")) return { ok: false, reason: "backslash" };
  if (raw.includes("://") || URL_SCHEME_RE.test(raw)) return { ok: false, reason: "scheme" };
  if (raw.startsWith("/")) return { ok: false, reason: "absolute" };
  if (WINDOWS_DRIVE_RE.test(raw)) return { ok: false, reason: "drive" };
  if (raw === "~" || raw.startsWith("~/")) return { ok: false, reason: "home" };
  if (raw === "" || raw === "." || raw === "./") {
    return allowRoot ? { ok: true, path: "." } : { ok: false, reason: "root_forbidden" };
  }
  const withoutLeadingDot = raw.startsWith("./") ? raw.slice(2) : raw;
  const parts = withoutLeadingDot.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (part === "") return { ok: false, reason: "empty_segment" };
    if (part === ".") continue;
    if (part === "..") return { ok: false, reason: "traversal" };
    if (isHiddenGitSegment(part)) return { ok: false, reason: "git_dir" };
    clean.push(part);
  }
  if (clean.length === 0) {
    return allowRoot ? { ok: true, path: "." } : { ok: false, reason: "root_forbidden" };
  }
  const normalized = clean.join("/");
  if (normalized.startsWith("/")) return { ok: false, reason: "absolute" };
  if (WINDOWS_DRIVE_RE.test(normalized)) return { ok: false, reason: "drive" };
  if (normalized === "~" || normalized.startsWith("~/")) return { ok: false, reason: "home" };
  return { ok: true, path: normalized };
}

/**
 * Maps a git diff path (relative to repo root) into the current workspace cwd (A6).
 * - `worktreeRelativeCwd === ""`: identity mapping.
 * - non-empty string: only files strictly inside that prefix are openable, with prefix stripped.
 * - `null` / missing (non-string): never guess -> `openable: false`.
 */
export function mapDiffPathToWorkspaceRelative(
  diffPath: string,
  worktreeRelativeCwd: string | null | undefined,
): { workspaceRelativePath: string | null; openable: boolean } {
  if (typeof worktreeRelativeCwd !== "string") {
    return { workspaceRelativePath: null, openable: false };
  }
  const safeDiff = validateWorkspaceRelativePath(diffPath, { allowRoot: false });
  if (!safeDiff.ok) {
    return { workspaceRelativePath: null, openable: false };
  }
  if (worktreeRelativeCwd === "" || worktreeRelativeCwd === ".") {
    return { workspaceRelativePath: safeDiff.path, openable: true };
  }
  const trimmedPrefix = worktreeRelativeCwd.replace(/^\/+|\/+$/g, "");
  if (trimmedPrefix === "") {
    return { workspaceRelativePath: safeDiff.path, openable: true };
  }
  const safePrefix = validateWorkspaceRelativePath(trimmedPrefix, { allowRoot: false });
  if (!safePrefix.ok) {
    return { workspaceRelativePath: null, openable: false };
  }
  const prefixWithSlash = `${safePrefix.path}/`;
  if (!safeDiff.path.startsWith(prefixWithSlash)) {
    return { workspaceRelativePath: null, openable: false };
  }
  const relative = safeDiff.path.slice(prefixWithSlash.length);
  const safeRelative = validateWorkspaceRelativePath(relative, { allowRoot: false });
  if (!safeRelative.ok) {
    return { workspaceRelativePath: null, openable: false };
  }
  return { workspaceRelativePath: safeRelative.path, openable: true };
}

export type ResolveFileLinkResult =
  | { ok: true; relativePath: string }
  | { ok: false; reason: "invalid_encoding" | "outside_workspace" | "git_dir" | "invalid_path" | "no_root_path" };

function decodePercentOnce(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function normalizePosixRoot(root: string): string | null {
  if (!root.startsWith("/") || root.startsWith("//") || root.includes("\\")) return null;
  const trimmed = root.length > 1 ? root.replace(/\/+$/, "") : root;
  return trimmed || "/";
}

function normalizeWindowsAbs(raw: string): { drive: string; rest: string } | null {
  if (!WINDOWS_ABS_RE.test(raw)) return null;
  const drive = raw[0]!.toLowerCase();
  const rest = raw.slice(2).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!rest.startsWith("/")) return null;
  return { drive, rest };
}

/**
 * Resolves a T1 assistant file link path against the authoritative `rootPath` (A5).
 * - Percent-decodes first.
 * - POSIX absolute paths: case-sensitive with strict `/` boundary (`/app` never matches `/app-other`).
 * - Windows drive paths: case-insensitive drive letter, strict `/` boundary.
 * - Relative paths: validated inside workspace without escaping root.
 */
export function resolveFileLinkToWorkspacePath(
  rawLinkPath: string,
  rootPath: string | null | undefined,
): ResolveFileLinkResult {
  if (typeof rawLinkPath !== "string" || !rawLinkPath) {
    return { ok: false, reason: "invalid_path" };
  }
  const decoded = decodePercentOnce(rawLinkPath);
  if (decoded === null) return { ok: false, reason: "invalid_encoding" };
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return { ok: false, reason: "invalid_path" };
  }
  if (decoded.startsWith("//") || decoded.startsWith("\\\\") || decoded.includes("://")) {
    return { ok: false, reason: "outside_workspace" };
  }

  // Windows absolute path
  if (WINDOWS_ABS_RE.test(decoded)) {
    if (!rootPath) return { ok: false, reason: "no_root_path" };
    const normRoot = normalizeWindowsAbs(rootPath);
    const normLink = normalizeWindowsAbs(decoded);
    if (!normRoot || !normLink) return { ok: false, reason: "outside_workspace" };
    if (normRoot.drive !== normLink.drive) return { ok: false, reason: "outside_workspace" };
    const prefix = normRoot.rest === "/" ? "/" : `${normRoot.rest}/`;
    if (!normLink.rest.startsWith(prefix)) return { ok: false, reason: "outside_workspace" };
    const rel = normLink.rest.slice(prefix.length);
    const checked = validateWorkspaceRelativePath(rel, { allowRoot: false });
    if (!checked.ok) {
      return { ok: false, reason: checked.reason === "git_dir" ? "git_dir" : "outside_workspace" };
    }
    return { ok: true, relativePath: checked.path };
  }

  // POSIX absolute path
  if (decoded.startsWith("/")) {
    if (!rootPath) return { ok: false, reason: "no_root_path" };
    const normRoot = normalizePosixRoot(rootPath);
    if (!normRoot) return { ok: false, reason: "outside_workspace" };
    if (decoded.includes("\\")) return { ok: false, reason: "invalid_path" };
    const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
    if (!decoded.startsWith(prefix)) return { ok: false, reason: "outside_workspace" };
    const rel = decoded.slice(prefix.length);
    const checked = validateWorkspaceRelativePath(rel, { allowRoot: false });
    if (!checked.ok) {
      return { ok: false, reason: checked.reason === "git_dir" ? "git_dir" : "outside_workspace" };
    }
    return { ok: true, relativePath: checked.path };
  }

  // Relative path: reject Windows drive prefixes without slash or home paths
  if (WINDOWS_DRIVE_RE.test(decoded) || decoded === "~" || decoded.startsWith("~/")) {
    return { ok: false, reason: "outside_workspace" };
  }
  const checked = validateWorkspaceRelativePath(decoded, { allowRoot: false });
  if (!checked.ok) {
    if (checked.reason === "git_dir") return { ok: false, reason: "git_dir" };
    if (checked.reason === "traversal" || checked.reason === "drive" || checked.reason === "home") {
      return { ok: false, reason: "outside_workspace" };
    }
    return { ok: false, reason: "invalid_path" };
  }
  return { ok: true, relativePath: checked.path };
}

/**
 * Classifies line endings for text preservation (A4):
 * - No `\r`: `"lf"` (editable)
 * - Uniform `\r\n` everywhere: `"crlf"` (editable, re-serialized to `\r\n` on save)
 * - Mixed CRLF/LF or lone `\r`: `"mixed"` (read-only)
 */
export function detectTextLineEnding(content: string): WorkspaceFileLineEnding {
  if (!content.includes("\r")) return "lf";
  let hasCrlf = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < content.length && content.charCodeAt(i + 1) === 10) {
        hasCrlf = true;
        i += 1;
      } else {
        return "mixed";
      }
    } else if (ch === 10) {
      return "mixed";
    }
  }
  return hasCrlf ? "crlf" : "lf";
}

export function serializeContentForLineEnding(
  docText: string,
  lineEnding: "lf" | "crlf",
): string {
  if (lineEnding === "crlf") {
    return docText.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  }
  return docText;
}
