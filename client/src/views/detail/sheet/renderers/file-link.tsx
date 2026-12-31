import { FileCode2 } from "lucide-react";

export type FileLinkInfo = {
  raw: string;
  path: string;
  filename: string;
  extension: string;
  lineStart: number | null;
  lineEnd: number | null;
  label?: string;
  contextSnippet?: string;
};

const KNOWN_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "jsonc", "yaml", "yml", "toml", "ini", "env",
  "css", "scss", "sass", "less", "html", "htm", "xml", "svg",
  "md", "mdx", "txt", "csv", "tsv", "log",
  "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "cc", "hpp", "cs",
  "sh", "bash", "zsh", "fish", "ps1", "sql", "graphql", "gql", "proto",
  "png", "jpg", "jpeg", "webp", "gif", "pdf", "lock",
]);

const KNOWN_BASENAMES = new Set([
  "dockerfile", "makefile", "rakefile", "gemfile", "procfile", "license", "readme",
]);

const TIME_ONLY_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const URL_LIKE_RE = /^(?:https?|mailto|tel|javascript|vbscript|data|ftp):/i;
const HASH_LINE_RE = /^#L(\d+)(?:-L?(\d+))?$/i;
const COLON_LINE_RE = /^(.*?):(\d+)(?:-(\d+))?(?::\d+)?$/;
const INLINE_CODE_PATH_RE = /^(?:\.{0,2}\/|[A-Za-z0-9_@.-]+\/|[A-Za-z]:\\)[A-Za-z0-9_./\\@+-]+(?::\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-L?\d+)?)?$/;
const BARE_FILE_WITH_LINE_RE = /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/;

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitFilenameAndExt(filePath: string): { filename: string; extension: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  const filename = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  const dot = filename.lastIndexOf(".");
  if (dot > 0 && dot < filename.length - 1) {
    return { filename, extension: filename.slice(dot + 1).toLowerCase() };
  }
  return { filename, extension: "" };
}

function hasValidFileShape(filePath: string): boolean {
  if (!filePath || filePath.length > 512) return false;
  if (/\s{2,}/.test(filePath)) return false;
  if (TIME_ONLY_RE.test(filePath)) return false;
  if (URL_LIKE_RE.test(filePath)) return false;
  const { filename, extension } = splitFilenameAndExt(filePath);
  if (!filename) return false;
  if (extension && KNOWN_EXTENSIONS.has(extension)) return true;
  if (KNOWN_BASENAMES.has(filename.toLowerCase())) return true;
  return false;
}

function parseLineSuffix(rawPath: string): { path: string; lineStart: number | null; lineEnd: number | null } {
  let clean = rawPath;
  let lineStart: number | null = null;
  let lineEnd: number | null = null;

  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    const fragment = clean.slice(hashIdx);
    const match = HASH_LINE_RE.exec(fragment);
    if (match) {
      lineStart = Number(match[1]);
      lineEnd = match[2] ? Number(match[2]) : lineStart;
      clean = clean.slice(0, hashIdx);
    }
  }

  // Handle `:line` or `:start-end`, being careful not to strip Windows drive letter `C:\`.
  const colonMatch = COLON_LINE_RE.exec(clean);
  if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
    clean = colonMatch[1];
    lineStart = Number(colonMatch[2]);
    lineEnd = colonMatch[3] ? Number(colonMatch[3]) : lineStart;
  }

  if (lineStart !== null && (!Number.isSafeInteger(lineStart) || lineStart <= 0)) {
    lineStart = null;
    lineEnd = null;
  }
  if (lineEnd !== null && (!Number.isSafeInteger(lineEnd) || (lineStart !== null && lineEnd < lineStart))) {
    lineEnd = lineStart;
  }

  return { path: clean, lineStart, lineEnd };
}

export function parseLocalFileHref(href: string | undefined, label?: string): FileLinkInfo | null {
  if (!href || typeof href !== "string") return null;
  const trimmed = href.trim();
  if (!trimmed || URL_LIKE_RE.test(trimmed)) return null;

  let working = trimmed;
  if (/^file:\/\//i.test(working)) {
    working = decodeSafe(working.replace(/^file:\/\//i, ""));
    // Handle `file:///Users/...` or `file://localhost/Users/...`
    if (/^localhost\//i.test(working)) working = working.slice("localhost".length);
    if (/^\/[A-Za-z]:\//.test(working)) working = working.slice(1);
  } else if (/^sandbox:\//i.test(working)) {
    working = decodeSafe(working.replace(/^sandbox:\//i, "/"));
  } else if (working.startsWith("//") || working.startsWith("/api/")) {
    return null;
  } else {
    working = decodeSafe(working);
  }

  const parsed = parseLineSuffix(working);
  if (!hasValidFileShape(parsed.path)) return null;
  const { filename, extension } = splitFilenameAndExt(parsed.path);
  return {
    raw: trimmed,
    path: parsed.path,
    filename,
    extension,
    lineStart: parsed.lineStart,
    lineEnd: parsed.lineEnd,
    label,
  };
}

export function parseInlineCodeFileRef(code: string): FileLinkInfo | null {
  if (!code || typeof code !== "string") return null;
  const trimmed = code.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.length > 320) return null;
  if (TIME_ONLY_RE.test(trimmed) || URL_LIKE_RE.test(trimmed) || trimmed.startsWith("//")) return null;
  if (trimmed.includes("://") || trimmed.startsWith("/api/")) return null;
  if (!INLINE_CODE_PATH_RE.test(trimmed) && !BARE_FILE_WITH_LINE_RE.test(trimmed)) return null;

  const parsed = parseLineSuffix(trimmed);
  if (!hasValidFileShape(parsed.path)) return null;
  const { filename, extension } = splitFilenameAndExt(parsed.path);
  return {
    raw: trimmed,
    path: parsed.path,
    filename,
    extension,
    lineStart: parsed.lineStart,
    lineEnd: parsed.lineEnd,
  };
}

export function formatFileLineRange(info: FileLinkInfo): string | null {
  if (info.lineStart === null) return null;
  if (info.lineEnd !== null && info.lineEnd > info.lineStart) {
    return `${info.lineStart}-${info.lineEnd}`;
  }
  return String(info.lineStart);
}

export function formatFilePathWithLine(info: FileLinkInfo): string {
  const range = formatFileLineRange(info);
  return range ? `${info.path}:${range}` : info.path;
}

export function extractContextSnippetForFile(markdownBody: string, info: FileLinkInfo): string | undefined {
  if (!markdownBody) return undefined;
  const fenceRe = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g;
  const targetName = info.filename.toLowerCase();
  const targetPath = info.path.toLowerCase();
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(markdownBody)) !== null) {
    const start = Math.max(0, match.index - 180);
    const preamble = markdownBody.slice(start, match.index).toLowerCase();
    const content = match[2]!.trim();
    if (!content) continue;
    if (preamble.includes(targetPath) || (targetName.length > 4 && preamble.includes(targetName))) {
      return content.length > 1600 ? `${content.slice(0, 1600)}\n…` : content;
    }
  }
  return undefined;
}

export function FileLinkButton({
  info,
  children,
  onOpen,
}: {
  info: FileLinkInfo;
  children?: string;
  onOpen?: (info: FileLinkInfo) => void;
}) {
  const lineRange = formatFileLineRange(info);
  const display = children || info.label || formatFilePathWithLine(info);
  return (
    <button
      type="button"
      className="sheet-file-link"
      data-file-path={info.path}
      data-file-line={lineRange ?? undefined}
      onClick={() => onOpen?.(info)}
    >
      <FileCode2 size={12} aria-hidden="true" className="sheet-file-link-icon" />
      <span className="sheet-file-link-text">{display}</span>
    </button>
  );
}
