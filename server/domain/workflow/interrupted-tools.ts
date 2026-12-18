import type { ClosedTurnInspection, ClosedTurnTool } from "../ports/paseo.js";

export type InterruptedTurn = Extract<ClosedTurnInspection, { kind: "interrupted" }>;

export type InterruptedVerdict =
  | { safe: true; reason: "no_inflight_tool" | "read_only_tools" | "safe_checks" }
  | { safe: false; toolName: string; detail: string };

const READ_ONLY_PREFIX = /^(?:get|list|read|search|inspect)(?:_|$)/i;
const WRITE_FLAGS = new Set([
  "--write", "-w", "--fix", "-u", "--update", "--updatesnapshot",
  "--output", "--outdir", "--outfile", "--in-place", "--apply",
]);
const NPM_SCRIPTS = new Set(["test", "typecheck", "lint", "format:check", "check", "build", "vitest", "tsc"]);
const SAFE_DIRECT_COMMANDS = new Set([
  "cd", "echo", "printf", "set", "true", "false",
  "pwd", "ls", "dir", "which", "where", "cat", "head", "tail", "wc", "rg", "grep", "stat", "file", "uname",
]);

/** Classify every in-flight tool at the end of an interrupted turn. */
export function classifyInterruptedTurn(turn: InterruptedTurn): InterruptedVerdict {
  if (turn.runningTools.length === 0) return { safe: true, reason: "no_inflight_tool" };
  let allReadOnly = true;
  for (const tool of turn.runningTools) {
    const verdict = classifyTool(tool);
    if (!verdict.safe) return verdict;
    if (verdict.reason !== "read_only_tools") allReadOnly = false;
  }
  return { safe: true, reason: allReadOnly ? "read_only_tools" : "safe_checks" };
}

export function summarizeClosedTurnTool(tool: ClosedTurnTool): string {
  const target = (tool.command ?? tool.target ?? "").replace(/\s+/g, " ").trim();
  const summary = target ? `${tool.name.trim() || "unknown"}: ${target}` : tool.name.trim() || "unknown";
  return summary.length > 160 ? `${summary.slice(0, 159)}…` : summary;
}

function classifyTool(tool: ClosedTurnTool): InterruptedVerdict {
  const detailType = tool.detailType.trim().toLowerCase();
  if (detailType === "read" || detailType === "search" || detailType === "plan") {
    return { safe: true, reason: "read_only_tools" };
  }
  if (isReadOnlyMcpTool(tool)) return { safe: true, reason: "read_only_tools" };
  if (detailType === "shell" && typeof tool.command === "string" && isSafeShellCommand(tool.command)) {
    return { safe: true, reason: "safe_checks" };
  }
  return { safe: false, toolName: tool.name.trim() || "unknown", detail: summarizeClosedTurnTool(tool) };
}

function isReadOnlyMcpTool(tool: ClosedTurnTool): boolean {
  const name = tool.name.trim();
  if (!name) return false;
  const mcpNamed = tool.mcp === true || name.includes("__") || /[:/]/.test(name)
    || /(?:^|[_:/-])mcp(?:[_:/-]|$)/i.test(name);
  if (!mcpNamed) return false;
  // Split only namespace separators, never underscores inside the operation
  // name: `create_search_index` / `delete_read_replicas` / `update_list_items`
  // are writes even though a tail segment looks read-only.
  const operation = name.split(/__|[:/]/).filter(Boolean).at(-1) ?? name;
  return READ_ONLY_PREFIX.test(operation);
}

export function isSafeShellCommand(command: string): boolean {
  const segments = splitShellSegments(command);
  if (!segments || segments.length === 0) return false;
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    if (!tokens) return false;
    const withoutRedirects = stripRedirections(tokens);
    if (!withoutRedirects) return false;
    let index = 0;
    while (index < withoutRedirects.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(withoutRedirects[index]!)) index += 1;
    const argv = withoutRedirects.slice(index);
    if (argv.length === 0) continue;
    if (!isWhitelistedArgv(argv)) return false;
  }
  return true;
}

function splitShellSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    const next = command[index + 1];
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "`" || (char === "$" && next === "(")) return null;
      current += char;
      if (char === "\\" && next !== undefined) {
        current += next;
        index += 1;
        continue;
      }
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      current += char + next;
      index += 1;
      continue;
    }
    if (char === "`" || (char === "$" && next === "(")) return null;
    if ((char === "<" || char === ">") && next === "(") return null;
    if (char === "<") return null;
    if (char === "\n" || char === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    if (char === "&") {
      if (next === "&") {
        segments.push(current);
        current = "";
        index += 1;
        continue;
      }
      if (command[index - 1] === ">" || next === ">") {
        current += char;
        continue;
      }
      return null;
    }
    if (char === "|") {
      segments.push(current);
      current = "";
      if (next === "|") index += 1;
      continue;
    }
    current += char;
  }
  if (quote) return null;
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

function tokenizeSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else token += char;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && segment[index + 1] !== undefined) token += segment[++index]!;
      else token += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\" && segment[index + 1] !== undefined) {
      token += segment[++index]!;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
      continue;
    }
    token += char;
    started = true;
  }
  if (quote) return null;
  if (started) tokens.push(token);
  return tokens;
}

function stripRedirections(tokens: string[]): string[] | null {
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const match = /^(?:(\d+)|&)?(>>?)(.*)$/.exec(token);
    if (!match) {
      if (token.includes("<") || token.includes(">")) return null;
      kept.push(token);
      continue;
    }
    const [, , , rest] = match;
    if (rest.startsWith("&")) {
      if (/^&\d+$/.test(rest)) continue;
      return null;
    }
    const target = rest !== "" ? rest : tokens[++index];
    if (!target || !isTempRedirectTarget(target)) return null;
  }
  return kept;
}

function isTempRedirectTarget(target: string): boolean {
  const cleaned = target.replace(/^['"]|['"]$/g, "").trim();
  if (!cleaned) return false;
  if (cleaned === "/dev/null") return true;
  const normalized = cleaned.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) return false;
  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) return true;
  if (/^\$(?:TMPDIR|TEMP)(?:\/|$)/i.test(normalized) || /^\$\{(?:TMPDIR|TEMP)\}(?:\/|$)/i.test(normalized)) return true;
  if (/^%TEMP%(?:\/|$)/i.test(normalized)) return true;
  return /^\$env:TEMP(?:\/|$)/i.test(normalized);
}

function isWhitelistedArgv(argv: string[]): boolean {
  const raw = argv[0]!.toLowerCase();
  const args = argv.slice(1);
  if (SAFE_DIRECT_COMMANDS.has(raw)) return true;
  if (args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/i.test(arg))) return false;
  switch (raw) {
    case "find":
      return true;
    case "node":
      return args.length === 1 && /^(?:-v|--version)$/.test(args[0]!);
    case "git":
      return isSafeGit(args);
    case "npm":
    case "pnpm":
    case "yarn":
      return isSafePackageScript(args);
    case "npx":
      return isSafeRunner(args, true);
    case "vitest":
    case "tsc":
    case "eslint":
    case "biome":
    case "prettier":
    case "pytest":
    case "mypy":
      return isSafeRunner([raw, ...args], false);
    case "ruff":
      return args[0]?.toLowerCase() === "check" && !hasWriteFlag(args.slice(1));
    case "go":
      return ["test", "vet", "build"].includes(args[0]?.toLowerCase() ?? "");
    case "cargo":
      return ["test", "check", "clippy", "build"].includes(args[0]?.toLowerCase() ?? "") && !hasWriteFlag(args.slice(1));
    case "dotnet":
      return ["build", "test"].includes(args[0]?.toLowerCase() ?? "");
    case "mvn":
      return ["test", "compile", "verify"].includes(args[0]?.toLowerCase() ?? "");
    case "gradle":
      return ["test", "check", "compile"].includes(args[0]?.toLowerCase() ?? "");
    default:
      return false;
  }
}

function isSafeRunner(argv: string[], viaNpx: boolean): boolean {
  const name = argv[0]?.toLowerCase();
  if (!name) return false;
  if (viaNpx && !["vitest", "tsc", "eslint", "biome", "prettier"].includes(name)) return false;
  const args = argv.slice(1);
  if (hasWriteFlag(args)) return false;
  if (name === "pytest" || name === "mypy") return viaNpx ? false : true;
  return true;
}

function isSafePackageScript(args: string[]): boolean {
  if (args.length === 0 || hasWriteFlag(args)) return false;
  const runFlag = args[0]!.toLowerCase() === "run";
  const script = (runFlag ? args[1] : args[0])?.toLowerCase() ?? "";
  if (!script) return false;
  return NPM_SCRIPTS.has(script) || script.startsWith("check:");
}

function hasWriteFlag(args: string[]): boolean {
  return args.some((arg) => {
    const flag = arg.toLowerCase().split("=")[0]!;
    return WRITE_FLAGS.has(flag);
  });
}

function isSafeGit(args: string[]): boolean {
  const sub = args[0]?.toLowerCase() ?? "";
  const rest = args.slice(1);
  if (["status", "diff", "log", "show", "rev-parse", "ls-files", "grep", "describe"].includes(sub)) {
    return !rest.some((arg) => /^--(?:output|ext-diff|textconv)(?:=|$)/i.test(arg));
  }
  if (sub === "branch") {
    return rest.length === 1 && ["--list", "-a", "-r", "--show-current"].includes(rest[0]!.toLowerCase());
  }
  if (sub === "tag") {
    return rest.length > 0 && ["-l", "--list"].includes(rest[0]!.toLowerCase())
      && rest.slice(1).every((arg) => !arg.startsWith("-"));
  }
  if (sub === "remote") {
    return rest.every((arg) => ["-v", "--verbose"].includes(arg.toLowerCase()));
  }
  return false;
}
