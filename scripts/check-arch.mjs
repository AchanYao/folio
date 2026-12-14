// Read-only architecture ratchet. Exit 0 when client/server/shared/cli stay
// inside scripts/arch-baseline.json; exit 1 otherwise. There is no flag to
// rewrite the baseline: raising a ceiling would let a new violation replace
// an old one, which is the failure this gate exists to catch.

import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  classifyEdges,
  importEdges,
  isSource,
  lineCount,
  loadTexts,
  stronglyConnected,
} from "./arch-metrics.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");
const defaultBaseline = path.join(scriptDir, "arch-baseline.json");
const MAX_FILE_LINES = 800;
const CROSS_KEYS = ["domainToPaseo", "domainToApiPresent", "serviceToRouteModule", "paseoToDomain"];

export function checkArchitecture(root, baselinePath) {
  const violations = [];
  const notes = [];
  const baseline = readBaseline(baselinePath, violations);
  if (!baseline) return { ok: false, violations, notes };
  const texts = loadTexts(root, { includeTests: false });
  const sourceFiles = [...texts.keys()].filter(isSource).sort();
  const { edges } = importEdges(texts, sourceFiles);
  checkLayers(edges, violations);
  const cycles = stronglyConnected(sourceFiles, edges).map((item) => item.members);
  checkCycles(cycles, baseline.cycles, violations, notes);
  checkCross(classifyEdges(texts, edges), baseline.crossLayerEdges, violations, notes);
  checkLengths(texts, sourceFiles, baseline.over800, violations, notes);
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
    if (data.version !== 1) problems.push("version 必须为 1");
    if (typeof data.baseCommit !== "string" || !/^[0-9a-f]{40}$/.test(data.baseCommit)) {
      problems.push("baseCommit 必须是 40 位十六进制提交号");
    }
    if (data.maxFileLines !== MAX_FILE_LINES) problems.push(`maxFileLines 必须为 ${MAX_FILE_LINES}`);
    if (!validCycles(data.cycles)) problems.push("cycles 必须是成员不少于 2 的字符串数组列表");
    if (!validCross(data.crossLayerEdges)) problems.push("crossLayerEdges 必须包含四类 \"from -> to\" 列表");
    if (!validOver(data.over800)) problems.push("over800 的每一项必须是大于 800 的整数");
  }
  if (problems.length > 0) {
    for (const problem of problems) violations.push(`baseline: ${problem}`);
    return null;
  }
  return data;
}

function validCycles(value) {
  return Array.isArray(value) && value.every((cycle) => (
    Array.isArray(cycle) && cycle.length >= 2 && cycle.every((member) => typeof member === "string" && member.length > 0)
  ));
}

function validCross(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return CROSS_KEYS.every((key) => (
    Array.isArray(value[key]) && value[key].every((item) => typeof item === "string" && item.includes(" -> "))
  ));
}

function validOver(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((lines) => Number.isInteger(lines) && lines > MAX_FILE_LINES);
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

function checkCycles(current, baseline, violations, notes) {
  if (current.length > baseline.length) {
    violations.push(`cycle: 当前环数量 ${current.length} 超过基线 ${baseline.length}`);
  } else if (current.length < baseline.length) {
    notes.push(`可收紧 cycles: ${baseline.length} → ${current.length}`);
  }
  for (const cycle of current) {
    const covered = baseline.some((allowed) => cycle.every((member) => allowed.includes(member)));
    if (!covered) violations.push(`cycle: [${cycle.join(", ")}] 不是任何基线环的子集`);
  }
}

function pairCounts(pairs) {
  const counts = new Map();
  for (const pair of pairs) counts.set(pair, (counts.get(pair) ?? 0) + 1);
  return counts;
}

function checkCross(layers, baseline, violations, notes) {
  for (const key of CROSS_KEYS) {
    const current = pairCounts(layers[key].map((edge) => `${edge.from} -> ${edge.to}`));
    const allowed = pairCounts(baseline[key]);
    const names = [...new Set([...allowed.keys(), ...current.keys()])].sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const have = current.get(name) ?? 0;
      const cap = allowed.get(name) ?? 0;
      if (have > cap) {
        const places = layers[key]
          .filter((edge) => `${edge.from} -> ${edge.to}` === name)
          .map((edge) => `${edge.from}:${edge.line} 引用 ${edge.specifier}`)
          .join("；");
        violations.push(`cross:${key}: ${name} 出现 ${have} 次，基线允许 ${cap} 次（${places}）`);
      } else if (have < cap) notes.push(`可收紧 ${key}: ${name} ${cap} → ${have}`);
    }
  }
}

function checkLengths(texts, sourceFiles, over800, violations, notes) {
  for (const file of sourceFiles) {
    const lines = lineCount(texts.get(file));
    if (Object.hasOwn(over800, file)) {
      const cap = over800[file];
      if (lines > cap) violations.push(`over800: ${file} 为 ${lines} 行，超过基线上限 ${cap}`);
      else if (lines < cap) notes.push(`可收紧 over800: ${file} ${cap} → ${lines}`);
    } else if (lines > MAX_FILE_LINES) {
      violations.push(`over800: ${file} 为 ${lines} 行，超过 ${MAX_FILE_LINES} 且不在基线中`);
    }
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
