// Read-only architecture gate. Exit 0 when client/server/shared/cli satisfy the
// final-state rules; exit 1 otherwise. There is no flag to rewrite the baseline:
// cycles and cross-layer edges are hard zero, and the three remaining oversized
// files are capped exceptions that may only shrink.

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  HELPER_NAMES,
  classifyEdges,
  duplicateHelpers,
  importEdges,
  isSource,
  lineCount,
  loadTexts,
  stronglyConnected,
  stripForIdentifiers,
} from "./arch-metrics.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");
const defaultBaseline = path.join(scriptDir, "arch-baseline.json");
const MAX_FILE_LINES = 800;
const MAX_OVER800_EXCEPTIONS = 3;
const CROSS_KEYS = ["domainToPaseo", "domainToApiPresent", "serviceToRouteModule", "paseoToDomain"];
const ALLOWED_HELPER_FILE = "server/http/validate.ts";
const ALLOWED_ENV_FILES = new Set(["server/config.ts", "server/windows-native.ts"]);
const CLIENT_CODE_EXT = /\.(?:ts|tsx|js|jsx)$/;
const UI_RULES = [
  {
    name: "ui:select",
    pattern: /<select(?=[\s/>])/g,
    allowedFile: "client/src/components/ui/select.tsx",
    message: "使用了原生 <select>，请改用 Select 组件",
  },
  {
    name: "ui:disclosure",
    pattern: /<details(?=[\s/>])/g,
    allowedFile: "client/src/components/ui/disclosure.tsx",
    message: "使用了原生 <details>，请改用 Disclosure 组件",
  },
];
const TOKENS_FILE = "client/src/styles/tokens.css";

export function checkArchitecture(root, baselinePath) {
  const violations = [];
  const notes = [];
  const baseline = readBaseline(baselinePath, violations);
  if (!baseline) return { ok: false, violations, notes };
  const texts = loadTexts(root, { includeTests: false });
  const sourceFiles = [...texts.keys()].filter(isSource).sort();
  const { edges } = importEdges(texts, sourceFiles);
  checkLayers(edges, violations);
  checkCycles(stronglyConnected(sourceFiles, edges), violations);
  checkCross(classifyEdges(texts, edges), violations);
  checkLengths(texts, sourceFiles, baseline.over800, violations, notes);
  checkHelpers(texts, sourceFiles, violations);
  checkProcessEnv(texts, sourceFiles, violations);
  checkUiPrimitives(texts, violations);
  checkCssColors(root, violations);
  checkAgentsIndex(root, violations);
  return { ok: violations.length === 0, violations, notes };
}

function readBaseline(baselinePath, violations) {
  let raw;
  try {
    if (!statSync(baselinePath, { throwIfNoEntry: false })?.isFile()) {
      violations.push(`baseline: 找不到基线文件 ${baselinePath}`);
      return null;
    }
    raw = readFileSync(baselinePath, "utf8");
  } catch (error) {
    violations.push(`baseline: 无法读取基线文件 ${baselinePath} (${error.message})`);
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    violations.push(`baseline: 基线不是合法 JSON (${error.message})`);
    return null;
  }
  const problems = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) problems.push("基线必须是 JSON 对象");
  else {
    if (data.version !== 2) problems.push("version 必须为 2");
    if (Object.hasOwn(data, "cycles")) {
      problems.push("已废弃字段 cycles 不得出现在基线中（循环依赖必须为 0）");
    }
    if (Object.hasOwn(data, "crossLayerEdges")) {
      problems.push("已废弃字段 crossLayerEdges 不得出现在基线中（跨层依赖必须为 0）");
    }
    if (typeof data.baseCommit !== "string" || !/^[0-9a-f]{40}$/.test(data.baseCommit)) {
      problems.push("baseCommit 必须是 40 位十六进制提交号");
    }
    if (data.maxFileLines !== MAX_FILE_LINES) problems.push(`maxFileLines 必须为 ${MAX_FILE_LINES}`);
    checkOver800Baseline(data.over800, problems);
  }
  if (problems.length > 0) {
    for (const problem of problems) violations.push(`baseline: ${problem}`);
    return null;
  }
  return data;
}

function checkOver800Baseline(value, problems) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    problems.push("over800 必须是受控例外映射");
    return;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_OVER800_EXCEPTIONS) {
    problems.push(`over800 受控例外最多 ${MAX_OVER800_EXCEPTIONS} 个，当前 ${entries.length} 个`);
  }
  for (const [file, entry] of entries) {
    if (!file || file.startsWith("/") || file.split("/").includes("..")) {
      problems.push(`over800 文件路径非法: ${file}`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`over800 "${file}" 必须是 { maxLines, reason } 对象`);
      continue;
    }
    if (!Number.isInteger(entry.maxLines) || entry.maxLines <= MAX_FILE_LINES) {
      problems.push(`over800 "${file}" 的 maxLines 必须是大于 ${MAX_FILE_LINES} 的整数`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
      problems.push(`over800 "${file}" 必须写明非空 reason`);
    }
  }
}

function layerName(file) {
  if (file.startsWith("shared/")) return "shared";
  if (file.startsWith("client/")) return "client";
  if (file.startsWith("server/")) return "server";
  if (file.startsWith("cli/")) return "cli";
  return "other";
}

function checkLayers(edges, violations) {
  for (const edge of edges) {
    const from = layerName(edge.from);
    const to = layerName(edge.to);
    let reason = "";
    if (from === "shared" && to !== "shared") reason = "shared 只能依赖 shared";
    else if (from === "client" && to !== "client" && to !== "shared") reason = "client 只能依赖 client 或 shared";
    else if (from === "server" && (to === "client" || to === "cli")) reason = "server 不能依赖 client 或 cli";
    if (!reason) continue;
    violations.push(`layer: ${edge.from}:${edge.line} 引用 ${edge.specifier}（${edge.to}），${reason}`);
  }
}

function checkCycles(cycles, violations) {
  for (const cycle of cycles) {
    violations.push(`cycle: [${cycle.members.join(", ")}] 存在循环依赖，必须为 0 环`);
  }
}

function pairCounts(pairs) {
  const counts = new Map();
  for (const pair of pairs) counts.set(pair, (counts.get(pair) ?? 0) + 1);
  return counts;
}

function checkCross(layers, violations) {
  for (const key of CROSS_KEYS) {
    const edges = layers[key];
    if (edges.length === 0) continue;
    const counts = pairCounts(edges.map((edge) => `${edge.from} -> ${edge.to}`));
    const names = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const places = edges
        .filter((edge) => `${edge.from} -> ${edge.to}` === name)
        .map((edge) => `${edge.from}:${edge.line} 引用 ${edge.specifier}`)
        .join("；");
      violations.push(`cross:${key}: ${name} 出现 ${counts.get(name)} 次，只允许 0 次（${places}）`);
    }
  }
}

function checkLengths(texts, sourceFiles, over800, violations, notes) {
  const seen = new Set();
  for (const file of sourceFiles) {
    const lines = lineCount(texts.get(file));
    if (Object.hasOwn(over800, file)) {
      seen.add(file);
      const cap = over800[file].maxLines;
      if (lines > cap) {
        violations.push(`over800: ${file} 为 ${lines} 行，超过受控例外上限 ${cap}`);
      } else if (lines <= MAX_FILE_LINES) {
        notes.push(`可移除 over800: ${file} 已降至 ${lines} 行`);
      } else if (lines < cap) {
        notes.push(`可收紧 over800: ${file} ${cap} → ${lines}`);
      }
    } else if (lines > MAX_FILE_LINES) {
      violations.push(`over800: ${file} 为 ${lines} 行，超过 ${MAX_FILE_LINES} 且不在基线例外中`);
    }
  }
  for (const file of Object.keys(over800).sort()) {
    if (!seen.has(file)) notes.push(`可移除 over800: ${file} 不存在于源码集`);
  }
}

function lineNumber(text, index) {
  return text.slice(0, index).split("\n").length;
}

function checkHelpers(texts, sourceFiles, violations) {
  const helpers = duplicateHelpers(texts, sourceFiles);
  for (const name of HELPER_NAMES) {
    for (const item of helpers[name] ?? []) {
      if (item.file === ALLOWED_HELPER_FILE) continue;
      violations.push(
        `helper: ${item.file}:${item.line} 定义了本地校验原语 ${name}，只允许在 ${ALLOWED_HELPER_FILE} 中定义`,
      );
    }
  }
}

function checkProcessEnv(texts, sourceFiles, violations) {
  for (const file of sourceFiles) {
    if (!file.startsWith("server/") || ALLOWED_ENV_FILES.has(file)) continue;
    const stripped = stripForIdentifiers(texts.get(file));
    const lines = new Set();
    for (const match of stripped.matchAll(/\bprocess\.env\b/g)) {
      lines.add(lineNumber(stripped, match.index));
    }
    for (const line of [...lines].sort((a, b) => a - b)) {
      violations.push(
        `env: ${file}:${line} 直接读取 process.env，只允许在 server/config.ts 或 server/windows-native.ts 中读取`,
      );
    }
  }
}

function checkUiPrimitives(texts, violations) {
  for (const file of [...texts.keys()].sort()) {
    if (!file.startsWith("client/src/") || !CLIENT_CODE_EXT.test(file)) continue;
    const stripped = stripForIdentifiers(texts.get(file));
    for (const rule of UI_RULES) {
      if (file === rule.allowedFile) continue;
      const lines = new Set();
      for (const match of stripped.matchAll(rule.pattern)) {
        lines.add(lineNumber(stripped, match.index));
      }
      for (const line of [...lines].sort((a, b) => a - b)) {
        violations.push(`${rule.name}: ${file}:${line} ${rule.message}`);
      }
    }
  }
}

function cssFiles(root) {
  const files = [];
  const walkCss = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkCss(full);
      else if (entry.isFile() && entry.name.endsWith(".css")) files.push(full);
    }
  };
  const stylesDir = path.join(root, "client", "src", "styles");
  if (statSync(stylesDir, { throwIfNoEntry: false })?.isDirectory()) walkCss(stylesDir);
  const stylesFile = path.join(root, "client", "src", "styles.css");
  if (statSync(stylesFile, { throwIfNoEntry: false })?.isFile()) files.push(stylesFile);
  return files
    .map((full) => path.relative(root, full).split(path.sep).join("/"))
    .filter((file) => file !== TOKENS_FILE)
    .sort();
}

function blankCss(text) {
  return text.replace(/[^\n]/g, " ");
}

function stripCssForColors(text) {
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, (block) => blankCss(block));
  return withoutComments.replace(
    /url\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^)]*)\)/gi,
    (match) => (/data:image\/svg\+xml/i.test(match) ? blankCss(match) : match),
  );
}

function cssDeclarationValues(css) {
  const values = [];
  let segmentStart = 0;
  let i = 0;
  while (i < css.length) {
    const char = css[i];
    if (char === '"' || char === "'") {
      i += 1;
      while (i < css.length) {
        if (css[i] === "\\") i += 2;
        else if (css[i] === char) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (char === "{" || char === "}" || char === ";") {
      if (char === ";" || char === "}") {
        const segment = css.slice(segmentStart, i);
        const colon = segment.indexOf(":");
        if (colon !== -1) {
          const property = segment.slice(0, colon).trim();
          if (/^(?:--[A-Za-z0-9_-]+|[A-Za-z-]+)$/.test(property)) {
            values.push({ value: segment.slice(colon + 1), offset: segmentStart + colon + 1 });
          }
        }
      }
      segmentStart = i + 1;
    }
    i += 1;
  }
  return values;
}

function checkCssColors(root, violations) {
  for (const file of cssFiles(root)) {
    const raw = readFileSync(path.join(root, file), "utf8");
    const css = stripCssForColors(raw);
    for (const { value, offset } of cssDeclarationValues(css)) {
      const report = (match, token) => {
        violations.push(
          `ui:color: ${file}:${lineNumber(css, offset + match.index)} 使用了硬编码颜色 ${token}，请改用设计令牌（var(--...)）`,
        );
      };
      for (const match of value.matchAll(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g)) {
        report(match, match[0]);
      }
      for (const match of value.matchAll(/\brgba?\(/gi)) {
        report(match, match[0]);
      }
      for (const match of value.matchAll(/\bhsla?\(/gi)) {
        const after = value.slice(match.index + match[0].length);
        if (/^\s*var\(--/.test(after)) continue;
        report(match, match[0]);
      }
    }
  }
}

function checkAgentsIndex(root, violations) {
  const agentsPath = path.join(root, "AGENTS.md");
  let raw;
  try {
    if (!statSync(agentsPath, { throwIfNoEntry: false })?.isFile()) {
      violations.push("docs: 找不到 AGENTS.md");
      return;
    }
    raw = readFileSync(agentsPath, "utf8");
  } catch (error) {
    violations.push(`docs: 无法读取 AGENTS.md (${error.message})`);
    return;
  }
  const heading = raw.match(/^## Where to Edit[^\n]*$/m);
  if (!heading || heading.index === undefined) {
    violations.push('docs: AGENTS.md 缺少 "## Where to Edit" 章节');
    return;
  }
  const rest = raw.slice(heading.index + heading[0].length);
  const nextHeading = rest.match(/^## /m);
  const section = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  let parsed = 0;
  for (const match of section.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g)) {
    const target = match[1].trim().replace(/^<|>$/g, "");
    if (!target || target.startsWith("#") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) continue;
    const repoPath = target.split("#")[0].split("?")[0];
    if (!repoPath) continue;
    parsed += 1;
    checkDocPath(root, repoPath, false, `链接 ${target}`, violations);
  }
  for (const line of section.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.split("|");
    if (cells.length < 4) continue;
    const second = cells[2];
    if (/^[\s:-]+$/.test(second)) continue;
    for (const match of second.matchAll(/`([^`]+)`/g)) {
      const target = match[1].trim();
      if (!target) continue;
      parsed += 1;
      checkDocPath(root, target, target.endsWith("/"), `索引表路径 ${target}`, violations);
    }
  }
  if (parsed === 0) violations.push("docs: AGENTS.md 索引表未解析到任何仓库路径");
}

function checkDocPath(root, target, expectDir, label, violations) {
  if (target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) {
    violations.push(`docs: AGENTS.md ${label} 必须是仓库内相对路径`);
    return;
  }
  if (target.replace(/\\/g, "/").split("/").includes("..")) {
    violations.push(`docs: AGENTS.md ${label} 不得包含路径穿越 ..`);
    return;
  }
  const abs = path.resolve(root, target);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    violations.push(`docs: AGENTS.md ${label} 超出仓库根目录`);
    return;
  }
  const stat = statSync(abs, { throwIfNoEntry: false });
  if (!stat) {
    violations.push(`docs: AGENTS.md ${label} 不存在`);
    return;
  }
  if (expectDir && !stat.isDirectory()) {
    violations.push(`docs: AGENTS.md ${label} 必须指向目录`);
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return path.resolve(entry) === self;
  }
}

function fail(message) {
  process.stderr.write(`${message}\n不得通过调高基线绕过；基线只允许收紧。\n`);
  process.exit(1);
}

function main() {
  let root = defaultRoot;
  let baselinePath = defaultBaseline;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) fail("check-arch: --root 需要目录");
      root = path.resolve(value);
      i += 1;
    } else if (arg === "--baseline") {
      const value = argv[i + 1];
      if (!value) fail("check-arch: --baseline 需要文件路径");
      baselinePath = path.resolve(value);
      i += 1;
    } else {
      fail(`check-arch: 未知参数 ${arg}`);
    }
  }
  const result = checkArchitecture(root, baselinePath);
  if (!result.ok) fail(result.violations.join("\n"));
  process.stdout.write(["architecture check passed", ...result.notes].join("\n") + "\n");
}

if (isDirectRun()) main();