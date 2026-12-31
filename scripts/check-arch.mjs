// Read-only architecture gate. Exit 0 when client/server/shared/cli satisfy the
// final-state rules; exit 1 otherwise. There is no flag to rewrite the baseline:
// cycles and cross-layer edges are hard zero, and the three remaining oversized
// files are capped exceptions that may only shrink.

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  HELPER_NAMES,
  classifyEdges,
  inspectRepoPath,
  isSource,
  lineCount,
  loadRepoCodeInventory,
  resolveRealRepoFile,
  scanSources,
  stronglyConnected,
  stripForIdentifiers,
} from "./arch-metrics.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");
const defaultBaseline = path.join(scriptDir, "arch-baseline.json");
const MAX_FILE_LINES = 800;
const MAX_OVER800_EXCEPTIONS = 3;
const CROSS_KEYS = ["domainToPaseo", "domainToDrivers", "driversToDomain", "domainToApiPresent", "serviceToRouteModule", "paseoToDomain", "storeToDomain", "storeToUpper"];
const ALLOWED_HELPER_FILE = "server/http/validate.ts";
const ALLOWED_ENV_FILES = new Set(["server/config.ts", "server/windows-native.ts"]);
const CLIENT_CODE_EXT = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const JS_TS_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const NODE_ALLOWED_EXTS = new Set([".js", ".mjs", ".json"]);
const THIN_CLI_ENTRY = "cli/folio-thin.ts";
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
  const { texts, untrustedEntries, rootReal } = loadRepoCodeInventory(root);
  const sourceFiles = [...texts.keys()].filter(isSource).sort();
  const { edges, references, loaderAccesses, helpers, sdkReferences } = scanSources(texts, sourceFiles, root, rootReal, { includeSdk: true });
  checkCodeIntegrity(untrustedEntries, references, violations);
  checkImportSuffixes(references, root, rootReal, violations);
  checkThinCli(references, loaderAccesses, texts, root, violations);
  checkCliMcpBoundary(untrustedEntries, references, loaderAccesses, texts, root, violations);
  checkPaseoInternalSdk(sdkReferences, violations);
  checkPermissionProxyBoundary(texts, sourceFiles, references, violations);
  checkLayers(edges, violations);
  checkCycles(stronglyConnected(sourceFiles, edges), violations);
  checkCross(classifyEdges(texts, edges), violations);
  checkDomainSqlite(references, violations);
  checkDomainDb(texts, sourceFiles, violations);
  checkStoreDomainDynamicLoads(references, violations);
  checkLengths(texts, sourceFiles, baseline.over800, violations, notes);
  checkHelpers(helpers, violations);
  checkProcessEnv(texts, sourceFiles, violations);
  checkUiPrimitives(texts, violations);
  checkCssColors(root, violations);
  checkAgentsIndex(root, violations);
  checkAgentArchitecture(texts, sourceFiles, references, violations);
  checkReadRedact(texts, sourceFiles, references, violations);
  checkClientEffectLanguage(texts, sourceFiles, violations);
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

function checkHelpers(helpers, violations) {
  for (const name of HELPER_NAMES) {
    for (const item of helpers[name] ?? []) {
      if (item.file === ALLOWED_HELPER_FILE) continue;
      violations.push(
        `helper: ${item.file}:${item.line} 定义了本地校验原语 ${name}，只允许在 ${ALLOWED_HELPER_FILE} 中定义`,
      );
    }
  }
}

function checkCodeIntegrity(untrustedEntries, references, violations) {
  for (const entry of untrustedEntries) {
    violations.push(`integrity: ${entry.path} 非可扫描普通源码/目录（${entry.kind}），代码树禁链接或非普通文件`);
  }
  for (const ref of references) {
    const blocked = ref.blockedCandidate;
    if (!blocked || (blocked.status === "file" && blocked.candidate.endsWith(".json"))) continue;
    violations.push(`integrity: ${ref.from}:${ref.line} 引用 ${ref.specifier} 命中不可采信候选 ${blocked.candidate}（${blocked.status}），禁静默丢边或回退`);
  }
}

function checkImportSuffixes(references, root, rootReal, violations) {
  for (const ref of references) {
    if (!ref.isLocal) continue;
    const location = `suffix: ${ref.from}:${ref.line} ${ref.specifier}`;
    const { cleanSpecifier } = ref;
    if (ref.from.startsWith("client/src/")) {
      if (JS_TS_EXT_RE.test(cleanSpecifier)) violations.push(`${location}：client/src 本地说明符不得带 JS/TS 后缀`);
      continue;
    }
    if (!["server", "shared", "cli"].includes(layerName(ref.from))) continue;
    if (ref.from === "cli/folio.mjs" && ref.kind === "dynamic-import" && ref.specifier === "./folio.ts") continue;
    const ext = path.posix.extname(cleanSpecifier);
    if (NODE_ALLOWED_EXTS.has(ext)) continue;
    if (ref.isResolve && ext && !JS_TS_EXT_RE.test(cleanSpecifier) && ref.target === null
      && resolveRealRepoFile(root, rootReal, ref.base)) continue;
    violations.push(`${location}：本地代码说明符必须使用 .js/.mjs/.json 后缀`);
  }
}

const THIN_LOADERS = new Map([
  ["createRequire", "禁止调用 createRequire 绕过加载边界"],
  ["getBuiltinModule", "禁止调用 getBuiltinModule 绕过加载边界"],
  ["importMetaResolve", "禁止获取 import.meta.resolve 定位能力"],
  ["requireResolve", "禁止获取 require.resolve 定位能力"],
]);

function thinCodePath(file) {
  return file.startsWith("cli/") || file.startsWith("shared/");
}

function thinReferenceProblem(ref) {
  const { kind, specifier, cleanSpecifier, isLocal, isResolve, isDynamic, blockedCandidate, target } = ref;
  if (kind === "require" || kind === "import-equals" || kind === "create-require") {
    if (isResolve) return isLocal ? `禁定位本地路径 ${specifier}（require.resolve）` : "禁止 require.resolve 定位";
    return `禁止 require() 加载（${kind}${specifier === null ? "" : `: ${specifier}`}）`;
  }
  if (isDynamic) return `动态目标不可静态证明（${kind}）`;
  if (!isLocal) {
    if (cleanSpecifier === "node:module" || cleanSpecifier.startsWith("node:module/")) return `禁止依赖 node:module（${specifier}）`;
    if (!specifier.startsWith("node:")) return `禁止依赖第三方包 ${specifier}`;
    return isResolve ? `禁止 import.meta.resolve 定位 ${specifier}` : null;
  }
  if (isResolve) return `禁定位本地路径 ${specifier}`;
  if (!specifier.startsWith(".")) return `本地依赖 ${specifier} 使用未配置别名（configFile:false）`;
  if (blockedCandidate) {
    return `无法信任本地依赖 ${specifier}（优先候选 ${blockedCandidate.candidate} 为 ${blockedCandidate.status}，非普通源码，禁回退）`;
  }
  if (target === null) return `无法解析本地依赖 ${specifier}`;
  return thinCodePath(target) ? null : `跨界依赖 ${specifier}（${target}），只允许 cli/shared`;
}

function checkThinCli(references, loaderAccesses, texts, root, violations) {
  if (!texts.has(THIN_CLI_ENTRY)) {
    const status = inspectRepoPath(root, THIN_CLI_ENTRY);
    if (status !== "missing") {
      violations.push(`thin-cli: ${THIN_CLI_ENTRY} 入口存在但非可扫描普通源码（${status}），禁链接或非普通文件作入口`);
    }
    return;
  }

  const groupThin = (items) => {
    const byFile = new Map();
    for (const item of items) {
      if (!thinCodePath(item.from)) continue;
      if (!byFile.has(item.from)) byFile.set(item.from, []);
      byFile.get(item.from).push(item);
    }
    return byFile;
  };
  const refsByFile = groupThin(references);
  const accessesByFile = groupThin(loaderAccesses);
  const pending = new Set([THIN_CLI_ENTRY]);
  for (const file of pending) {
    for (const ref of refsByFile.get(file) ?? []) {
      const problem = thinReferenceProblem(ref);
      if (problem) violations.push(`thin-cli: ${file}:${ref.line} ${problem}`);
      else if (ref.target !== null && texts.has(ref.target)) pending.add(ref.target);
    }
    for (const access of accessesByFile.get(file) ?? []) {
      violations.push(`thin-cli: ${file}:${access.line} ${THIN_LOADERS.get(access.kind)}`);
    }
  }
}

function checkCliMcpBoundary(untrustedEntries, references, loaderAccesses, texts, root, violations) {
  const pending = new Set([...texts.keys()].filter((file) => file.startsWith("cli/mcp")));
  for (const entry of untrustedEntries) {
    if (entry.path.startsWith("cli/mcp")) {
      violations.push(`cli-mcp: ${entry.path} 入口存在但非可扫描普通源码（${entry.kind}），禁链接或非普通文件作入口`);
    }
  }
  if (pending.size === 0) return;
  const groupByFile = (items) => {
    const byFile = new Map();
    for (const item of items) {
      if (!thinCodePath(item.from)) continue;
      if (!byFile.has(item.from)) byFile.set(item.from, []);
      byFile.get(item.from).push(item);
    }
    return byFile;
  };
  const refsByFile = groupByFile(references);
  const accessesByFile = groupByFile(loaderAccesses);
  for (const file of pending) {
    for (const ref of refsByFile.get(file) ?? []) {
      const problem = thinReferenceProblem(ref);
      if (problem) {
        violations.push(`cli-mcp: ${file}:${ref.line} ${problem}`);
      } else if (ref.target?.endsWith(".json")) {
        // The scanner canonicalizes exact JSON paths, so check the original candidate too.
        const status = inspectRepoPath(root, ref.base);
        if (status !== "file") violations.push(`cli-mcp: ${file}:${ref.line} 无法信任本地依赖 ${ref.specifier}（优先候选 ${ref.base} 为 ${status}）`);
      } else if (ref.target !== null && texts.has(ref.target)) {
        pending.add(ref.target);
      }
    }
    for (const access of accessesByFile.get(file) ?? []) {
      violations.push(`cli-mcp: ${file}:${access.line} ${THIN_LOADERS.get(access.kind)}`);
    }
  }
}

function checkPaseoInternalSdk(references, violations) {
  const prefix = "@getpaseo/client/internal";
  for (const { from, line, cleanSpecifier, specifier } of references) {
    if (from === "server/paseo/official.ts" || !cleanSpecifier) continue;
    if (cleanSpecifier === prefix || cleanSpecifier.startsWith(`${prefix}/`)) {
      violations.push(`paseo-sdk: ${from}:${line} 引用 ${specifier}，内部 SDK 仅允许在 server/paseo/official.ts 使用`);
    }
  }
}

const PERMISSION_TRANSPORT_FILE = "server/paseo/human-permission-transport.ts";
const PERMISSION_TRANSPORT_IMPORTERS = new Set([
  "server/paseo/official.ts",
  "server/paseo/permission-proxy.ts",
]);
const PERMISSION_PROXY_FILE = "server/paseo/permission-proxy.ts";
const PERMISSION_PROXY_IMPORTERS = new Set([
  "server/api/human/permissions.ts",
  "server/app.ts",
]);

function checkPermissionProxyBoundary(texts, sourceFiles, references, violations) {
  for (const file of sourceFiles) {
    if (file === PERMISSION_TRANSPORT_FILE) continue;
    const stripped = stripForIdentifiers(texts.get(file));
    for (const match of stripped.matchAll(/\brespondToPermission\s*\(/g)) {
      const line = lineNumber(stripped, match.index);
      violations.push(
        `permission-proxy: ${file}:${line} 禁止调用 respondToPermission()，仅允许在 ${PERMISSION_TRANSPORT_FILE} 中调用`,
      );
    }
  }
  for (const ref of references) {
    if (!ref.isLocal || !ref.target) continue;
    if (ref.target === PERMISSION_TRANSPORT_FILE && !PERMISSION_TRANSPORT_IMPORTERS.has(ref.from)) {
      violations.push(
        `permission-proxy: ${ref.from}:${ref.line} 禁止导入 ${PERMISSION_TRANSPORT_FILE}（仅允许 official.ts 与 permission-proxy.ts）`,
      );
    }
    if (ref.target === PERMISSION_PROXY_FILE && !PERMISSION_PROXY_IMPORTERS.has(ref.from)) {
      violations.push(
        `permission-proxy: ${ref.from}:${ref.line} 禁止导入 ${PERMISSION_PROXY_FILE}（仅允许 server/api/human/permissions.ts 与组合根 server/app.ts）`,
      );
    }
  }
}

function checkDomainSqlite(references, violations) {
  for (const { from, line, cleanSpecifier, specifier } of references) {
    if (!from.startsWith("server/domain/")) continue;
    if (cleanSpecifier === "better-sqlite3" || cleanSpecifier?.startsWith("better-sqlite3/")) {
      violations.push(`domain-sqlite: ${from}:${line} 引用 ${specifier}，domain 不得依赖 better-sqlite3`);
    }
  }
}

function bindSources(sources, texts) {
  return ts.createProgram([...sources.keys()], { noLib: true, noResolve: true, allowJs: true, types: [] }, {
    getSourceFile: (file) => sources.get(file),
    getDefaultLibFileName: () => "", writeFile: () => {}, getCurrentDirectory: () => "",
    getCanonicalFileName: (file) => file, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    fileExists: (file) => texts.has(file), readFile: (file) => texts.get(file),
  }).getTypeChecker();
}

function checkDomainDb(texts, sourceFiles, violations) {
  const files = new Map();
  for (const file of sourceFiles) {
    if (file.startsWith("server/domain/")) files.set(file, ts.createSourceFile(file, texts.get(file), ts.ScriptTarget.Latest, true));
  }
  if (!files.size) return;
  const checker = bindSources(files, texts);
  const ABSENT = -1, UNKNOWN = 0, NON_STORE = 1, STORE = 2;
  const storeName = /^(?:store|.+Store)$/;
  const storeWrappers = new Set(["Pick", "Omit", "Partial", "Readonly", "Required"]);
  const valueAssignments = new Set([
    ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ]);

  function unwrap(node) {
    while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
    return node;
  }

  function staticKey(node, seen = new Set()) {
    node = unwrap(node);
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = staticKey(span.expression, seen);
        if (part === undefined) return undefined;
        value += part + span.literal.text;
      }
      return value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticKey(node.left, seen), right = staticKey(node.right, seen);
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (decl?.getSourceFile() === node.getSourceFile() && ts.isVariableDeclaration(decl)
        && (decl.parent.flags & ts.NodeFlags.Const) && !seen.has(decl)) {
        seen.add(decl);
        const key = staticKey(decl.initializer, seen);
        seen.delete(decl);
        return key;
      }
    }
  }

  const namedKey = (node) => ts.isComputedPropertyName(node) ? staticKey(node.expression) : node.text;
  const accessKey = (node) => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? staticKey(node.argumentExpression) : undefined;
  const isAssignment = (node) => ts.isBinaryExpression(node) && valueAssignments.has(node.operatorToken.kind);
  const ref = (node, path = []) => ({ node, path });

  function valueSymbol(node, key) {
    if (ts.isPropertyAccessExpression(node)) return checker.getSymbolAtLocation(node.name);
    if (ts.isElementAccessExpression(node)) return key === undefined ? undefined
      : checker.getPropertyOfType(checker.getTypeAtLocation(node.expression), key);
    return checker.getSymbolAtLocation(node);
  }

  for (const sf of files.values()) {
    const inputs = new Map(); // TS Symbol -> same-file value/type sources
    const accesses = new Map(); // source site -> projected receivers before accessing db
    const calls = [];
    const facts = new Map();
    let allowNames = false;

    function add(map, key, values) {
      if (!key || values.length === 0) return;
      const existing = map.get(key);
      if (existing) existing.push(...values);
      else map.set(key, values);
    }

    function bind(target, sources, symbol) {
      target = unwrap(target);
      if (isAssignment(target)) {
        bind(target.left, [...sources, ref(target.right)]);
      } else if (ts.isObjectBindingPattern(target) || ts.isObjectLiteralExpression(target)) {
        for (const entry of ts.isObjectBindingPattern(target) ? target.elements : target.properties) {
          if (ts.isSpreadAssignment(entry)) {
            bind(entry.expression, sources);
            continue;
          }
          if (ts.isBindingElement(entry) && entry.dotDotDotToken) {
            bind(entry.name, sources);
            continue;
          }
          const name = ts.isBindingElement(entry) ? entry.propertyName ?? entry.name : entry.name;
          if (!name) continue;
          const key = namedKey(name);
          if (key === "db") add(accesses, name, sources);
          const projected = key === undefined ? [] : sources.map(({ node, path }) => ref(node, [...path, key]));
          if (ts.isShorthandPropertyAssignment(entry)) {
            bind(entry.name, projected, checker.getShorthandAssignmentValueSymbol(entry));
          } else if (ts.isPropertyAssignment(entry)) {
            bind(entry.initializer, projected);
          } else if (ts.isBindingElement(entry)) {
            if (entry.initializer) projected.push(ref(entry.initializer));
            bind(entry.name, projected);
          }
        }
      } else {
        add(inputs, symbol ?? valueSymbol(target, accessKey(target)), sources);
      }
    }

    function contextualParameterType(node) {
      const fn = node.parent;
      if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return undefined;
      const context = checker.getContextualType(fn);
      const signature = context && checker.getSignaturesOfType(context, ts.SignatureKind.Call)[0];
      const param = signature?.getDeclaration()?.parameters[fn.parameters.indexOf(node)];
      return param?.getSourceFile() === sf ? param.type : undefined;
    }

    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) {
        const sources = [];
        const type = node.type ?? (ts.isParameter(node) ? contextualParameterType(node) : undefined);
        if (type) sources.push(ref(type));
        if (node.initializer) sources.push(ref(node.initializer));
        if (!sources.length && ts.isObjectBindingPattern(node.name)) sources.push(ref(node));
        bind(node.name, sources);
      } else if (isAssignment(node)) {
        bind(node.left, [ref(node.right)]);
      }
      if (accessKey(node) === "db") add(accesses, node, [ref(node.expression)]);
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && staticKey(node.arguments[1]) === "db") calls.push(node);
      ts.forEachChild(node, visit);
    }
    visit(sf);

    function isFolioStore(name) {
      if (!name) return false;
      if (!ts.isIdentifier(name)) return (name.right ?? name.name)?.text === "FolioStore";
      return name.text === "FolioStore" || checker.getSymbolAtLocation(name)?.declarations?.some((decl) =>
        ts.isImportSpecifier(decl) && (decl.propertyName ?? decl.name).text === "FolioStore");
    }

    function staticIndexKeys(node) {
      if (ts.isParenthesizedTypeNode(node)) return staticIndexKeys(node.type);
      if (ts.isLiteralTypeNode(node) && ts.isStringLiteralLike(node.literal)) return [node.literal.text];
      if (!ts.isUnionTypeNode(node)) return null;
      const keys = new Set();
      for (const part of node.types) {
        const literals = staticIndexKeys(part);
        if (!literals) return null;
        for (const key of literals) keys.add(key);
      }
      return keys;
    }

    function bindTypeParams(decl, site, outer) {
      if (!decl?.typeParameters?.length) return outer;
      // Explicit nested instantiations have distinct sites. A recursive alias revisits
      // its sites, so keep only the most recent occurrence of each in the lexical scope.
      const origin = `${site.pos}:${site.end}`;
      const sites = [origin, ...(outer?.sites.filter((item) => item !== origin) ?? [])];
      const bindings = { params: new Map(outer?.params), sites, key: sites.join(";") };
      for (const [i, param] of decl.typeParameters.entries()) {
        const argument = site.typeArguments?.[i];
        if (argument || param.default) bindings.params.set(checker.getSymbolAtLocation(param.name), {
          node: argument ?? param.default, scope: argument ? outer : bindings,
        });
      }
      return bindings;
    }

    const projectionKey = (part) => typeof part === "string" ? part : part.key;

    function memberKindInDecl(decl, path, bindings, seen) {
      const [part, ...rest] = path;
      const key = projectionKey(part);
      let kind = ABSENT;
      for (const member of decl.members) {
        if (member.name && member.type && namedKey(member.name) === key
          && !member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)) {
          kind = Math.max(kind, typeKind(member.type, rest, bindings, seen));
          if (kind === STORE) return kind;
        }
      }
      if (kind !== ABSENT) return kind;
      for (const clause of decl.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const base of clause.types) {
          kind = Math.max(kind, typeKind(base, path, bindings, seen));
          if (kind === STORE) return kind;
        }
      }
      return kind;
    }

    function combineKinds(kinds) {
      if (kinds.includes(STORE)) return STORE;
      if (kinds.includes(UNKNOWN)) return UNKNOWN;
      return kinds.includes(NON_STORE) ? NON_STORE : ABSENT;
    }

    function typeKind(node, path, bindings, seen = new Map()) {
      const scope = bindings?.key ?? "";
      const pathKey = `${scope}|${JSON.stringify(path.map(projectionKey))}`;
      let paths = seen.get(node);
      if (!paths) seen.set(node, paths = new Set());
      if (paths.has(pathKey)) return UNKNOWN;
      paths.add(pathKey);
      try {
        if (ts.isParenthesizedTypeNode(node)) return typeKind(node.type, path, bindings, seen);
        if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
          return combineKinds(node.types.map((part) => typeKind(part, path, bindings, seen)));
        }
        if (ts.isIndexedAccessTypeNode(node)) {
          const keys = staticIndexKeys(node.indexType);
          if (keys) {
            // A repeated index in the same scope grows the projection if its prior key is still pending.
            if (path.some((part) => typeof part !== "string" && part.index === node && part.scope === scope)) return UNKNOWN;
            return combineKinds(Array.from(keys, (key) => typeKind(node.objectType, [{ key, index: node, scope }, ...path], bindings, seen)));
          }
        }
        if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
          const name = ts.isTypeReferenceNode(node) ? node.typeName : node.expression;
          const symbol = checker.getSymbolAtLocation(name);
          const bound = bindings?.params.get(symbol);
          if (bound) return typeKind(bound.node, path, bound.scope, seen);
          if (symbol?.flags & ts.SymbolFlags.TypeParameter) return UNKNOWN;
          if (!path.length && isFolioStore(name)) return STORE;
          const decl = symbol?.declarations?.find((entry) => entry.getSourceFile() === sf
            && (ts.isTypeAliasDeclaration(entry) || ts.isInterfaceDeclaration(entry) || ts.isClassDeclaration(entry)));
          if (decl) {
            bindings = bindTypeParams(decl, node, bindings);
            if (ts.isTypeAliasDeclaration(decl)) return typeKind(decl.type, path, bindings, seen);
            if (path.length) {
              const kind = memberKindInDecl(decl, path, bindings, seen);
              if (kind !== ABSENT) return kind;
            }
          }
          if (ts.isIdentifier(name) && storeWrappers.has(name.text) && node.typeArguments?.[0]) {
            return typeKind(node.typeArguments[0], path, bindings, seen);
          }
        }
        if (path.length) {
          if (ts.isTypeLiteralNode(node)) return memberKindInDecl(node, path, bindings, seen);
          const [part, ...rest] = path;
          const member = checker.getPropertyOfType(checker.getTypeAtLocation(node), projectionKey(part));
          let kind = member ? UNKNOWN : ABSENT;
          for (const decl of member?.declarations ?? []) {
            if (decl.getSourceFile() !== sf || !decl.type) continue;
            kind = Math.max(kind, typeKind(decl.type, rest, bindings, seen));
            if (kind === STORE) break;
          }
          return kind;
        }
        return node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.UnknownKeyword
          || node.kind === ts.SyntaxKind.ObjectKeyword ? UNKNOWN : NON_STORE;
      } finally {
        paths.delete(pathKey);
        if (!paths.size) seen.delete(node);
      }
    }

    function symbolKind(symbol, path, seen) {
      if (!symbol || seen.has(symbol)) return UNKNOWN;
      if (!path.length && facts.has(symbol)) return facts.get(symbol);
      seen.add(symbol);
      let kind = UNKNOWN;
      for (const source of inputs.get(symbol) ?? []) {
        kind = Math.max(kind, classify(source.node, [...source.path, ...path], seen, path.length === 0));
        if (kind === STORE) break;
      }
      if (kind !== STORE) {
        for (const decl of symbol.declarations ?? []) {
          if (decl.getSourceFile() !== sf) continue;
          if (decl.type) kind = Math.max(kind, classify(decl.type, path, seen, false));
          if (ts.isShorthandPropertyAssignment(decl)) {
            const origin = checker.getShorthandAssignmentValueSymbol(decl);
            const value = symbolKind(origin, path, seen);
            kind = Math.max(kind, value || (allowNames && !path.length && storeName.test(decl.name.text) ? STORE : UNKNOWN));
          } else if (decl.initializer && ts.isPropertyAssignment(decl)) {
            kind = Math.max(kind, classify(decl.initializer, path, seen, path.length === 0));
          }
          if (kind === STORE) break;
        }
      }
      seen.delete(symbol);
      return kind;
    }

    function knownKind(node, path, seen) {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
        return Math.max(classify(node.expression, path, seen, path.length === 0), typeKind(node.type, path));
      }
      if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return classify(node.expression, path, seen);
      if (ts.isTypeNode(node)) return Math.max(UNKNOWN, typeKind(node, path));
      if (ts.isIdentifier(node)) return symbolKind(checker.getSymbolAtLocation(node), path, seen);
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const key = accessKey(node);
        return Math.max(symbolKind(valueSymbol(node, key), path, seen),
          key === undefined ? UNKNOWN : classify(node.expression, [key, ...path], seen, false));
      }
      if (path.length) {
        const [key, ...rest] = path;
        if (ts.isObjectLiteralExpression(node)) {
          let kind = UNKNOWN;
          for (const prop of node.properties) {
            if (ts.isSpreadAssignment(prop)) kind = Math.max(kind, classify(prop.expression, path, seen, false));
            else if (prop.name && namedKey(prop.name) === key) kind = Math.max(kind, symbolKind(checker.getSymbolAtLocation(prop.name), rest, seen));
          }
          return kind;
        }
        const member = checker.getPropertyOfType(checker.getTypeAtLocation(node), key);
        return symbolKind(member, rest, seen);
      }
      if (ts.isNewExpression(node)) return isFolioStore(unwrap(node.expression)) ? STORE : NON_STORE;
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.some((prop) => ts.isSpreadAssignment(prop) && classify(prop.expression, [], seen) === STORE)
          ? STORE : NON_STORE;
      }
      if (ts.isLiteralExpression(node) || ts.isTemplateExpression(node) || ts.isArrayLiteralExpression(node)
        || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || node.kind === ts.SyntaxKind.TrueKeyword
        || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return NON_STORE;
      return UNKNOWN;
    }

    function classify(node, path = [], seen = new Set(), useName = true) {
      if (!node) return UNKNOWN;
      const kind = knownKind(node, path, seen);
      if (kind !== UNKNOWN || !allowNames || !useName) return kind;
      const name = path.at(-1) ?? (ts.isIdentifier(node) ? node.text : accessKey(node));
      return name !== undefined && storeName.test(name) ? STORE : UNKNOWN;
    }

    // Establish explicit Store, then known non-Store, before unresolved names can seed Store aliases.
    // A Store source discovered by that final pass still outranks a structural target annotation.
    for (const [accepted, names] of [[STORE, false], [NON_STORE, false], [STORE, true]]) {
      allowNames = names;
      let changed;
      do {
        changed = false;
        for (const [symbol, sources] of inputs) {
          if ((facts.get(symbol) ?? UNKNOWN) >= accepted) continue;
          if (sources.some(({ node, path }) => classify(node, path) === accepted)) {
            facts.set(symbol, accepted);
            changed = true;
          }
        }
      } while (changed);
    }

    function reflection(node, path = [], seen = new Set()) {
      node = unwrap(node);
      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node);
        if (!symbol?.declarations?.length) return path.length === 1 && (
          (node.text === "Reflect" && path[0] === "get") || (node.text === "Object" && path[0] === "getOwnPropertyDescriptor"));
        if (seen.has(symbol)) return false;
        seen.add(symbol);
        const result = inputs.get(symbol)?.some((source) => reflection(source.node, [...source.path, ...path], seen)) ?? false;
        seen.delete(symbol);
        return result;
      }
      const key = accessKey(node);
      return key !== undefined && reflection(node.expression, [key, ...path], seen);
    }

    for (const call of calls) {
      if (reflection(call.expression)) add(accesses, call, [ref(call.arguments[0])]);
    }
    for (const [site, receivers] of accesses) {
      if (!receivers.some(({ node, path }) => classify(node, path) === STORE)) continue;
      const line = sf.getLineAndCharacterOfPosition(site.getStart(sf)).line + 1;
      violations.push(`domain-db: ${sf.fileName}:${line} 禁止直接访问 store.db；请改用 FolioStore 受控能力`);
    }
  }
}

function checkStoreDomainDynamicLoads(references, violations) {
  for (const { from, line, kind, isDynamic } of references) {
    if (!isDynamic) continue;
    const layer = from.startsWith("server/store/") ? "store" : from.startsWith("server/domain/") ? "domain" : null;
    if (layer) violations.push(`${layer}-dynamic: ${from}:${line} ${kind} 的目标必须为静态字面量`);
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

const AGENT_HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
const AGENT_ROUTE_METHODS = new Set([...AGENT_HTTP_METHODS, "use", "all", "route", "on", "mount"]);
const fnNode = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
const unwrapAst = (node) => { while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression; return node; };
function walkAst(node, fn) { if (!node) return; fn(node); ts.forEachChild(node, (child) => walkAst(child, fn)); }
const srcNorm = (text) => text.replace(/\s+/g, "").replace(/'/g, '"');
const nodeLine = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const textValue = (node) => { node = unwrapAst(node); return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null; };
const keyName = (name) => { name = unwrapAst(name); if (!name || ts.isComputedPropertyName(name)) return null; return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : null; };
function pathValue(node, env) {
  node = unwrapAst(node); if (!node) return null; if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text; if (ts.isIdentifier(node)) return env.get(node.text) ?? null;
  if (!ts.isTemplateExpression(node)) return null; let value = node.head.text; for (const span of node.templateSpans) { const part = pathValue(span.expression, env); if (part === null) return null; value += part + span.literal.text; } return value;
}
function agentAst(texts, references) {
  const parsed = new Map(), targets = new Map(); for (const ref of references) if (ref.target && (ref.kind === "import" || ref.kind === "export")) targets.set(`${ref.from}\0${ref.specifier}`, ref.target);
  const parse = (file) => { if (!parsed.has(file)) { const ext = path.posix.extname(file), kind = ext === ".tsx" ? ts.ScriptKind.TSX : ext === ".jsx" ? ts.ScriptKind.JSX : [".js", ".mjs", ".cjs"].includes(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS; parsed.set(file, ts.createSourceFile(file, texts.get(file) ?? "", ts.ScriptTarget.Latest, true, kind)); } return parsed.get(file); };
  return { parse, targets };
}
function agentImports(ast, file) {
  const map = new Map();
  for (const stmt of ast.parse(file).statements) { if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const spec = textValue(stmt.moduleSpecifier), target = spec ? ast.targets.get(`${file}\0${spec}`) : null; if (!target) continue;
    const { name, namedBindings } = stmt.importClause; if (name) map.set(name.text, { target, name: "default" }); if (namedBindings && ts.isNamedImports(namedBindings)) for (const el of namedBindings.elements) if (!el.isTypeOnly) map.set(el.name.text, { target, name: (el.propertyName ?? el.name).text });
  }
  return map;
}
function agentFindFunction(ast, file, name) {
  for (const stmt of ast.parse(file).statements) { if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && stmt.body) return stmt; if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) { const init = unwrapAst(decl.initializer); if (ts.isIdentifier(decl.name) && decl.name.text === name && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return init; }
  }
  return null;
}
function agentResolveFunction(ast, file, name) {
  const own = agentFindFunction(ast, file, name); if (own) return { file, fn: own };
  const imported = agentImports(ast, file).get(name), fn = imported ? agentFindFunction(ast, imported.target, imported.name) : null; return fn ? { file: imported.target, fn } : null;
}
function findTopVar(stmts, name) {
  for (let i = 0; i < stmts.length; i += 1) { const stmt = stmts[i]; if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.name.text === name) return { stmt, decl, index: i }; }
  return null; }
function callName(node) { const callee = unwrapAst(node.expression); return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null; }
function callOf(node) { node = unwrapAst(node); return node && ts.isCallExpression(node) ? node : null; }
function directCall(stmt) { return stmt && ts.isExpressionStatement(stmt) ? callOf(stmt.expression) : null; }
function statementsOf(node) { return !node ? [] : ts.isBlock(node) ? node.statements : [node]; }
function isName(node, name) { return !!node && ts.isIdentifier(node) && node.text === name; }
function bindFunctionEnv(fn, args) {
  const env = new Map(); fn.parameters.forEach((param, index) => { if (ts.isIdentifier(param.name) && index > 0 && args[index] != null) env.set(param.name.text, args[index]); });
  if (fn.body && ts.isBlock(fn.body)) for (const stmt of fn.body.statements) { if (!ts.isVariableStatement(stmt)) continue; for (const decl of stmt.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.initializer && !env.has(decl.name.text)) { const value = pathValue(decl.initializer, env); if (value !== null) env.set(decl.name.text, value); } }
  const appParam = fn.parameters[0]?.name; return { env, appName: appParam && ts.isIdentifier(appParam) ? appParam.text : "app" }; }
function checkAgentArchitecture(texts, sourceFiles, references, violations) {
  const ast = agentAst(texts, references), serverFiles = sourceFiles.filter((file) => file.startsWith("server/")), agentFiles = serverFiles.filter((file) => file.startsWith("server/api/agent/"));
  const active = agentFiles.some((file) => file === "server/api/agent/rest.ts" || file === "server/api/agent/permissions.ts") || serverFiles.some((file) => /["'`]\/api\/agent\//.test(texts.get(file) ?? ""));
  if (active) { const closure = collectAgentClosure(ast, violations); checkAgentPolicy(ast, texts, closure, violations); checkAgentAuth(ast, texts, serverFiles, closure, violations); }
  if (agentFiles.length > 0) checkAgentGuard(ast, agentFiles, violations);
}
function collectAgentClosure(ast, violations) {
  const restFile = "server/api/agent/rest.ts", resolved = agentResolveFunction(ast, restFile, "mountAgentApi");
  const state = { routes: [], routeSet: new Set(), uses: [], registrations: new Set(), resolved };
  if (!resolved) { violations.push(`agent-policy: 缺少 ${restFile} 的 mountAgentApi`); return state; }
  const expand = (file, name, fn, args, stack) => {
    const key = `${file}#${name}`; if (stack.has(key)) return; const nextStack = new Set(stack).add(key), sf = ast.parse(file), { env, appName } = bindFunctionEnv(fn, args);
    const direct = new Set(statementsOf(fn.body).map(directCall).filter(Boolean));
    walkAst(fn.body, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = unwrapAst(node.expression);
      const onApp = (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && isName(callee.expression, appName);
      const passesApp = ts.isIdentifier(callee) && isName(node.arguments[0], appName);
      if (!onApp && !passesApp) return;
      state.registrations.add(node);
      const line = nodeLine(sf, node);
      if (!direct.has(node)) { violations.push(`agent-policy: ${file}:${line} 不受支持的嵌套路由注册`); return; }
      if (onApp) {
        const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
        if (method === "use") { state.uses.push({ file, line, path: pathValue(node.arguments[0], env), fnName: name }); return; }
        if (!AGENT_HTTP_METHODS.has(method)) { violations.push(`agent-policy: ${file}:${line} 不受支持注册 app.${method ?? "[computed]"}`); return; }
        const routePath = pathValue(node.arguments[0], env);
        if (routePath === null) { violations.push(`agent-policy: ${file}:${line} 动态路径`); return; }
        if (routePath.includes("*")) violations.push(`agent-policy: ${file}:${line} 展开含 * 业务路由 ${routePath}`);
        const routeKey = `${method.toUpperCase()} ${routePath}`;
        if (state.routeSet.has(routeKey)) violations.push(`agent-policy: ${file}:${line} 重复挂载 ${routeKey}`);
        state.routeSet.add(routeKey);
        state.routes.push({ key: routeKey, path: routePath, file, line });
        return;
      }
      const child = agentResolveFunction(ast, file, callee.text);
      if (!child) { violations.push(`agent-policy: ${file}:${line} 未解析子挂载 ${callee.text}`); return; }
      expand(child.file, callee.text, child.fn, node.arguments.map((arg) => pathValue(arg, env)), nextStack);
    });
  };
  expand(resolved.file, "mountAgentApi", resolved.fn, [], new Set()); const authUses = state.uses.filter((use) => use.fnName === "mountAgentApi" && use.path === "/api/agent/v1/*");
  for (const use of state.uses) if (!(authUses.length === 1 && use === authUses[0])) violations.push(`agent-policy: ${use.file}:${use.line} 不受支持或额外 app.use 注册`); return state;
}
function checkAgentPolicy(ast, texts, closure, violations) {
  if (texts.has("server/app.ts")) {
    const imported = [...agentImports(ast, "server/app.ts")].find(([, imp]) => imp.name === "mountAgentApi" && imp.target === closure.resolved?.file);
    const local = imported?.[0], factory = agentFindFunction(ast, "server/app.ts", "createApp");
    if (!local) violations.push("agent-policy: server/app.ts 缺少导入 mountAgentApi");
    else if (!statementsOf(factory?.body).some((stmt) => {
      const call = directCall(stmt);
      return call && isName(unwrapAst(call.expression), local) && isName(call.arguments[0], "app");
    })) violations.push("agent-policy: server/app.ts 未调用 mountAgentApi");
  }
  const permFile = "server/api/agent/permissions.ts", keys = new Set();
  if (!texts.has(permFile)) violations.push(`agent-policy: 缺少 ${permFile}`);
  else {
    const sf = ast.parse(permFile); let table = null;
    for (const stmt of sf.statements) if (ts.isVariableStatement(stmt)) for (const decl of stmt.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.name.text === "AGENT_ROUTE_POLICIES") table = unwrapAst(decl.initializer);
    if (!table || !ts.isObjectLiteralExpression(table)) violations.push(`agent-policy: ${permFile} 缺少 AGENT_ROUTE_POLICIES 对象字面量`);
    else for (const prop of table.properties) {
      if (ts.isSpreadAssignment(prop)) { violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 策略表 spread`); continue; }
      const key = ts.isPropertyAssignment(prop) ? keyName(prop.name) : null; if (!key) { violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 策略表计算键或非法成员`); continue; }
      if (keys.has(key)) violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 重复策略键 ${key}`); keys.add(key);
      const entry = unwrapAst(prop.initializer); if (!entry || !ts.isObjectLiteralExpression(entry)) { violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 策略条目非对象字面量 ${key}`); continue; }
      let hasClient = false, hasRun = false; for (const item of entry.properties) { if (ts.isSpreadAssignment(item)) { violations.push(`agent-policy: ${permFile}:${nodeLine(sf, item)} 策略条目含 spread ${key}`); continue; }
        const name = ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item) ? keyName(item.name) : null; if (name === "client") hasClient = true; if (name === "run") hasRun = true; }
      if (!hasClient) violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 策略条目缺 client ${key}`); if (!hasRun) violations.push(`agent-policy: ${permFile}:${nodeLine(sf, prop)} 策略条目缺 run ${key}`);
    }
  }
  const mounted = new Set(closure.routes.filter((route) => route.path.startsWith("/api/agent/v1/")).map((route) => route.key));
  for (const key of mounted) if (!keys.has(key)) violations.push(`agent-policy: 已挂载缺行 ${key}`); for (const key of keys) if (!mounted.has(key)) violations.push(`agent-policy: 策略孤立键 ${key}`);
}
function isAgentEndpointPredicate(callback) {
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return false;
  const route = callback.parameters[0]?.name;
  const expr = ts.isBlock(callback.body) && callback.body.statements.length === 1 && ts.isReturnStatement(callback.body.statements[0])
    ? callback.body.statements[0].expression : callback.body;
  const binary = (node, operator) => { node = unwrapAst(node); return node && ts.isBinaryExpression(node) && node.operatorToken.kind === operator ? node : null; };
  const property = (node, name) => { node = unwrapAst(node); return node && ts.isPropertyAccessExpression(node) && !node.questionDotToken && isName(node.expression, route?.text) && node.name.text === name; };
  const equality = (node, name, value) => { const comparison = binary(node, ts.SyntaxKind.EqualsEqualsEqualsToken); return comparison && property(comparison.left, name) && textValue(comparison.right) === value; };
  const both = binary(expr, ts.SyntaxKind.AmpersandAmpersandToken), startsWith = callOf(both?.left), negation = unwrapAst(both?.right);
  const start = startsWith && unwrapAst(startsWith.expression);
  const excluded = negation && ts.isPrefixUnaryExpression(negation) && negation.operator === ts.SyntaxKind.ExclamationToken
    ? binary(negation.operand, ts.SyntaxKind.AmpersandAmpersandToken) : null;
  return Boolean(start && ts.isPropertyAccessExpression(start) && start.name.text === "startsWith" && property(start.expression, "path") &&
    startsWith.arguments.length === 1 && textValue(startsWith.arguments[0]) === "/api/agent/" && excluded &&
    equality(excluded.left, "method", "ALL") && equality(excluded.right, "path", "/api/agent/v1/*"));
}

function checkAgentAuth(ast, texts, serverFiles, closure, violations) {
  for (const { path: route, file, line } of closure.routes) {
    if (!route.startsWith("/api/agent/v1/")) violations.push(`agent-auth: ${file}:${line} ${route} 必须在 /api/agent/v1/ 下`);
  }
  const hasAgentPrefix = (node) => {
    node = unwrapAst(node);
    const prefix = node && ts.isTemplateExpression(node) ? node.head.text : textValue(node);
    return prefix?.startsWith("/api/agent/");
  };
  // Compare exact nodes in the shared AST cache, not everything inside a mount's text span.
  for (const file of serverFiles) {
    const sf = ast.parse(file);
    walkAst(sf, (node) => {
      if (!ts.isCallExpression(node) || closure.registrations.has(node)) return;
      const callee = unwrapAst(node.expression);
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) ? textValue(callee.argumentExpression) : null;
      if (AGENT_ROUTE_METHODS.has(method)) {
        const pathArg = node.arguments[method === "on" ? 1 : 0];
        if (hasAgentPrefix(pathArg) || (pathArg && ts.isArrayLiteralExpression(pathArg) && pathArg.elements.some(hasAgentPrefix))) {
          violations.push(`agent-auth: ${file}:${nodeLine(sf, node)} 直挂 /api/agent/ 路由必须归属 mountAgentApi 闭包`);
        }
      }
      if (ts.isIdentifier(callee) && callee.text.startsWith("mount") && node.arguments.some(hasAgentPrefix)) {
        violations.push(`agent-auth: ${file}:${nodeLine(sf, node)} mount* 传 /api/agent/ 前缀必须归属 mountAgentApi 闭包`);
      }
    });
  }
  if (closure.resolved) checkAgentMiddleware(ast, closure.resolved, violations);
  checkAgentMissingPolicy(ast, texts, violations);
}

function checkAgentMiddleware(ast, { file, fn }, violations) {
  const sf = ast.parse(file), mount = statementsOf(fn.body), { appName } = bindFunctionEnv(fn, []);
  const emit = (message) => violations.push(`agent-auth: ${file} ${message}`);
  const norm = (node) => node ? srcNorm(node.getText(sf)) : "";
  const use = mount.map(directCall).find((call) => {
    const callee = call && unwrapAst(call.expression);
    return callee && ts.isPropertyAccessExpression(callee) && isName(callee.expression, appName) && callee.name.text === "use";
  });
  if (!use) { emit("缺少 /api/agent/v1/* 鉴权中间件"); return; }
  if (use !== directCall(mount[0])) emit("鉴权中间件必须为 mountAgentApi 第 0 条语句");
  if (textValue(use.arguments[0]) !== "/api/agent/v1/*") emit("鉴权中间件路径必须为 /api/agent/v1/*");
  const handler = unwrapAst(use.arguments[1]);
  if (!handler || !(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) || !ts.isBlock(handler.body)) { emit("鉴权中间件必须为块函数"); return; }
  const c = handler.parameters[0]?.name.text, next = handler.parameters[1]?.name.text, top = handler.body.statements;
  const ordered = (nodes, message) => { const present = nodes.filter(Boolean); if (present.some((node, i) => i > 0 && node.pos <= present[i - 1].pos)) emit(message); };
  const direct = (stmts, name) => stmts.map(directCall).find((call) => call && callName(call) === name);
  const conditional = (stmts, test) => stmts.find((stmt) => ts.isIfStatement(stmt) && norm(stmt.expression) === test);
  const binding = (stmts, name) => callOf(findTopVar(stmts, name)?.decl.initializer);
  const policy = (stmts, label) => {
    for (const stmt of stmts) {
      const guard = ts.isIfStatement(stmt) && !stmt.elseStatement && norm(stmt.expression) === "endpoint";
      const body = guard ? statementsOf(stmt.thenStatement) : [stmt];
      const call = body.length === 1 ? directCall(body[0]) : null;
      if (!call || callName(call) !== "assertAgentRouteAuthorized") continue;
      if (!guard) emit(`${label} assertAgentRouteAuthorized 必须位于 if (endpoint) 内`);
      if (call.arguments.length !== 3 || !isName(call.arguments[0], "actor") || norm(call.arguments[1]) !== "endpointMethod" || norm(call.arguments[2]) !== "endpoint.path") {
        emit("assertAgentRouteAuthorized 必须传入 (actor, endpointMethod, endpoint.path)");
      }
      return stmt;
    }
    emit(`${label}缺少 assertAgentRouteAuthorized`);
    return null;
  };
  const setActor = (stmts, key, actor, label) => {
    const stmt = stmts.find((stmt) => { const call = directCall(stmt); return call && norm(call.expression) === `${c}.set` && textValue(call.arguments[0]) === key && isName(call.arguments[1], actor); });
    if (!stmt) emit(`${label} 缺少 c.set("${key}", ${actor})`);
    return stmt;
  };
  const isNext = (node) => node && ts.isCallExpression(node) && isName(unwrapAst(node.expression), next);
  const awaitedNext = (stmt) => {
    const expr = stmt && ts.isExpressionStatement(stmt) && unwrapAst(stmt.expression);
    const call = expr && ts.isAwaitExpression(expr) && callOf(expr.expression);
    return isNext(call) && call.arguments.length === 0 ? call : null;
  };
  const tail = (branch, label) => {
    const forward = branch.map(awaitedNext).find(Boolean);
    if (!forward) emit(`${label}缺少 await next()`);
    const last = branch.at(-1), returns = last && ts.isReturnStatement(last) && !last.expression ? last : null;
    if (!returns) emit(`${label}缺少提前 return`);
    return { forward, returns };
  };

  const mcp = conditional(top, `${c}.req.method==="GET"&&${c}.req.path==="/api/agent/v1/mcp"`), mcpExit = statementsOf(mcp?.thenStatement);
  if (!mcp) emit("缺少 GET /mcp 405（Allow: POST）");
  else if (mcpExit.length !== 2 || norm(mcpExit[0]).replace(/;$/, "") !== `${c}.header("Allow","POST")` || !ts.isReturnStatement(mcpExit[1]) || norm(mcpExit[1].expression) !== `${c}.body(null,405)`) {
    emit("GET /mcp 405 必须设置 Allow: POST 并返回 405");
  }
  const header = findTopVar(top, "header")?.stmt, match = findTopVar(top, "match")?.stmt;
  if (mcp && [header, match].some((stmt) => stmt && stmt.pos < mcp.pos)) emit("GET /mcp 405 必须在认证之前");
  const ep = findTopVar(top, "endpoint"), find = callOf(ep?.decl.initializer), method = find && unwrapAst(find.expression);
  const matched = method && ts.isPropertyAccessExpression(method) && method.name.text === "find" ? callOf(method.expression) : null;
  if (!matched || !isName(unwrapAst(matched.expression), "matchedRoutes") || matched.arguments.length !== 1 || !isName(matched.arguments[0], c) || find.arguments.length !== 1) {
    emit("endpoint 必须为 matchedRoutes(c).find(...)");
  } else if (norm(find.arguments[0]).includes('.includes("*")')) emit('endpoint 禁止 .includes("*") 过滤');
  else if (!isAgentEndpointPredicate(unwrapAst(find.arguments[0]))) emit("endpoint 必须只排除 ALL /api/agent/v1/* 且按 /api/agent/ 前缀匹配");
  const em = findTopVar(top, "endpointMethod");
  if (norm(em?.decl.initializer) !== `endpoint?.method==="ALL"?${c}.req.method:(endpoint?.method??${c}.req.method)`) emit("endpointMethod 必须优先使用匹配路由的方法");

  const runIf = conditional(top, 'raw.startsWith("folio_run_")'), run = statementsOf(runIf?.thenStatement);
  if (!runIf) emit("缺少 folio_run_ 分支");
  else if (runIf.elseStatement) emit("folio_run_ 分支不得使用 else");
  const findRun = binding(run, "run"), current = direct(run, "assertStageRunCurrent");
  if (!findRun || callName(findRun) !== "findRunTokenByHash") emit("folio_run_ 分支缺少 findRunTokenByHash");
  if (!current) emit("folio_run_ 分支缺少 assertStageRunCurrent");
  const runPolicy = policy(run, "folio_run_ 分支"), runSet = setActor(run, "folioActor", "actor", "folio_run_ 分支");
  const runTail = tail(run, "folio_run_ 分支");
  ordered([findRun, current, runPolicy, runSet, runTail.forward, runTail.returns], "folio_run_ 分支顺序必须为 findRunTokenByHash < assertStageRunCurrent < assertAgentRouteAuthorized < c.set < await next() < return");

  const clientAuth = binding(top, "actor"), clientPolicy = policy(top, "desk_ 分支"), clientSet = setActor(top, "folioActor", "actor", "desk_ 分支");
  const clientNext = awaitedNext(top.at(-1));
  if (!clientAuth || callName(clientAuth) !== "authenticateClientToken") emit("缺少 authenticateClientToken");
  if (!clientNext) emit("desk_ 分支缺少 await next()");
  ordered([clientAuth, clientPolicy, clientSet, clientNext], "desk_ 分支顺序必须为 authenticateClientToken < assertAgentRouteAuthorized < c.set < await next()");
  const forwards = new Set([runTail.forward, clientNext]);
  walkAst(handler.body, (node) => { if (isNext(node) && !forwards.has(node)) emit(`${nodeLine(sf, node)} next() 只允许位于 folio_run_/desk_ 两分支的受控出口`); });
  ordered([mcp, ep?.stmt, em?.stmt, runIf, clientAuth, clientPolicy, clientNext], "顶层顺序必须为 GET /mcp 405 < endpoint < folio_run_ < client 认证 < client 策略 < next");
}

function checkAgentMissingPolicy(ast, texts, violations) {
  const file = "server/api/agent/permissions.ts", emit = (message) => violations.push(`agent-auth: ${file} ${message}`);
  if (!texts.has(file)) { emit("缺少文件"); return; }
  const sf = ast.parse(file), fn = agentFindFunction(ast, file, "assertAgentRouteAuthorized");
  if (!fn || !ts.isBlock(fn.body)) { emit("缺少 assertAgentRouteAuthorized"); return; }
  const top = fn.body.statements, lookup = findTopVar(top, "policy"), init = unwrapAst(lookup?.decl.initializer);
  if (!init || !ts.isElementAccessExpression(init) || !isName(init.expression, "AGENT_ROUTE_POLICIES") || !isName(init.argumentExpression, "key")) {
    emit("assertAgentRouteAuthorized 缺少策略查表"); return;
  }
  for (const stmt of top.slice(0, lookup.index)) walkAst(stmt, (node) => {
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) emit(`${nodeLine(sf, node)} assertAgentRouteAuthorized 查表前不得短路`);
  });
  const missing = top[lookup.index + 1];
  const isMissing = missing && ts.isIfStatement(missing) && srcNorm(missing.expression.getText(sf)) === "!policy" && !missing.elseStatement;
  const [run, client, extra] = statementsOf(isMissing ? missing.thenStatement : null);
  const rejectsRun = run && ts.isIfStatement(run) && !run.elseStatement && srcNorm(run.expression.getText(sf)) === 'actor.kind==="run"';
  const runBody = statementsOf(rejectsRun ? run.thenStatement : null);
  if (!client || !ts.isThrowStatement(client) || extra || runBody.length !== 1 || !ts.isThrowStatement(runBody[0])) emit("if (!policy) 必须对 run 与 agent 双身份 throw");
}
function checkAgentGuard(ast, agentFiles, violations) {
  for (const file of agentFiles) {
    const sf = ast.parse(file), line = (node) => nodeLine(sf, node), report = (node, message) => violations.push(`agent-guard: ${file}:${line(node)} ${message}`);
    walkAst(sf, (node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name?.text === "requireAdmin") report(node, "禁止声明 requireAdmin");
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "requireAdmin") report(node, "禁止声明 requireAdmin");
      else if (ts.isImportSpecifier(node) && ((node.propertyName ?? node.name).text === "requireAdmin" || node.name.text === "requireAdmin")) report(node, "禁止导入 requireAdmin");
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(unwrapAst(node.left)) && unwrapAst(node.left).text === "requireAdmin") report(node, "禁止赋值 requireAdmin");
      else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.some((el) => el.name.text === "requireAdmin" || el.propertyName?.text === "requireAdmin")) report(node, node.moduleSpecifier ? "禁止转出 requireAdmin" : "禁止导出 requireAdmin");
    });
    if (file === "server/api/agent/permissions.ts") continue;
    walkAst(sf, (node) => {
      if (!ts.isThrowStatement(node) || !/["'`]agent\.admin_only["'`]/.test(node.getText(sf))) return; let fn = node.parent; while (fn && !fnNode(fn)) fn = fn.parent;
      const allowed = Boolean(fn && fn.parent && ts.isCallExpression(fn.parent) && fn.parent.arguments.includes(fn) && ts.isPropertyAccessExpression(unwrapAst(fn.parent.expression)) && AGENT_ROUTE_METHODS.has(unwrapAst(fn.parent.expression).name.text)); if (!allowed) report(node, "禁止独立 helper 抛 agent.admin_only，请使用 requireClientActor");
    });
  }
}

const READ_REDACT_FILE = "server/read-redact.ts";
const PRESENT_FILE = "server/api/present.ts";
const PROTECTED_PRESENTERS = new Set([
  "presentActivity", "presentAssociation", "presentAttachSession", "presentComment", "presentDispatch", "presentStageRun",
]);

function readExpressionWrapper(node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node);
}

function unwrapReadExpression(node) {
  while (readExpressionWrapper(node)) node = node.expression;
  return node;
}

function checkReadRedact(texts, sourceFiles, references, violations) {
  const refs = new Map(references.flatMap((ref) => ref.specifier && ref.target ? [[`${ref.from}\0${ref.specifier}`, ref.target]] : []));
  function targets(specifier, file) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return false;
    const from = specifier.getSourceFile().fileName;
    const target = refs.get(`${from}\0${specifier.text}`) ?? (specifier.text.startsWith(".")
      ? path.posix.join(path.posix.dirname(from), specifier.text).replace(/\.js$/, ".ts") : null);
    return target === file;
  }

  const candidates = new Map();
  const sourceSet = new Set(sourceFiles);
  for (const [file, text] of texts) {
    if (!(sourceSet.has(file) || (file.startsWith("tests/") && JS_TS_EXT_RE.test(file)))) continue;
    if (file === PRESENT_FILE || text.includes("present") || (text.includes("allValues") && text.includes("knownSecrets"))) {
      candidates.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    }
  }
  const present = candidates.get(PRESENT_FILE);
  const declared = new Map([...PROTECTED_PRESENTERS].map((name) => [name, []]));
  for (const stmt of present?.statements ?? []) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) declared.get(stmt.name.text)?.push(stmt);
  }
  const importsPresent = (stmt) => ts.isImportDeclaration(stmt) && targets(stmt.moduleSpecifier, PRESENT_FILE);
  const active = texts.has(READ_REDACT_FILE) || [...declared.values()].some((decls) => decls.length)
    || [...candidates.values()].some((sf) => sf.statements.some((stmt) => {
      if (!importsPresent(stmt)) return false;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) return bindings.elements.some((el) => PROTECTED_PRESENTERS.has((el.propertyName ?? el.name).text));
      return bindings && ts.isNamespaceImport(bindings) && [...PROTECTED_PRESENTERS].some((name) => sf.text.includes(name));
    }));
  if (!active) return;

  // Let TypeScript bind lexical names; no filesystem reads, emit or diagnostics.
  const checker = bindSources(candidates, texts);
  function report(rule, node, message) {
    const sf = node.getSourceFile();
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push(`read-redact:${rule}: ${sf.fileName}:${line} ${message}`);
  }
  function canonicalType(type) {
    if (!type || !ts.isTypeReferenceNode(type) || type.typeArguments?.length) return false;
    const name = type.typeName;
    if (ts.isQualifiedName(name) && name.right.text === "ReadRedactor") {
      return checker.getSymbolAtLocation(name.left)?.declarations?.some((decl) => ts.isNamespaceImport(decl)
        && targets(decl.parent.parent.moduleSpecifier, READ_REDACT_FILE));
    }
    return checker.getSymbolAtLocation(name)?.declarations?.some((decl) => ts.isImportSpecifier(decl)
      && (decl.propertyName ?? decl.name).text === "ReadRedactor"
      && targets(decl.parent.parent.parent.moduleSpecifier, READ_REDACT_FILE));
  }

  const protectedSymbols = new Set();
  for (const file of [READ_REDACT_FILE, PRESENT_FILE]) {
    if (!texts.has(file)) violations.push(`read-redact:contract: 缺少 ${file}`);
  }
  if (present) {
    for (const [name, decls] of declared) {
      const [decl] = decls;
      const param = decl?.parameters[1];
      for (const { name: symbolName } of decls) protectedSymbols.add(checker.getSymbolAtLocation(symbolName));
      if (decls.length !== 1 || !decl.body || !decl.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
        || decl.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
        || !param || param.questionToken || param.initializer || param.dotDotDotToken || !canonicalType(param.type)) {
        report("contract", decl ?? present, `${name} 必须有唯一导出的实现、无重载，且第 2 形参为必填 ReadRedactor（来自 ${READ_REDACT_FILE}）`);
      }
    }
  }
  protectedSymbols.delete(undefined);

  for (const sf of candidates.values()) {
    const namespaces = new Set();
    const imported = new Set(sf === present ? protectedSymbols : []);
    for (const stmt of sf.statements) {
      if (!importsPresent(stmt) || stmt.importClause?.isTypeOnly) continue;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(checker.getSymbolAtLocation(bindings.name));
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly && PROTECTED_PRESENTERS.has((el.propertyName ?? el.name).text)) imported.add(checker.getSymbolAtLocation(el.name));
        }
      }
    }
    imported.delete(undefined);
    namespaces.delete(undefined);
    function checkCall(node) {
      let callee = node;
      while (callee.parent && readExpressionWrapper(callee.parent) && callee.parent.expression === callee) callee = callee.parent;
      const call = callee.parent;
      if (!ts.isCallExpression(call) || call.expression !== callee) {
        report("present-call", node, "受保护 presenter 仅可直接调用，禁止将其作为值传递");
        return;
      }
      const second = call.arguments[1] && unwrapReadExpression(call.arguments[1]);
      if (!second || ts.isSpreadElement(call.arguments[0]) || ts.isSpreadElement(second) || ts.isArrayLiteralExpression(second)
        || ts.isObjectLiteralExpression(second) || second.kind === ts.SyntaxKind.NullKeyword
        || ts.isVoidExpression(second) || (ts.isIdentifier(second) && second.text === "undefined")) {
        report("present-call", call, "受保护 presenter 必须显式传递第 2 个 ReadRedactor 实参");
      }
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        const named = clause && ts.isNamedExports(clause);
        const reexportsProtected = targets(node.moduleSpecifier, PRESENT_FILE) && (!named
          || clause.elements.some((el) => PROTECTED_PRESENTERS.has((el.propertyName ?? el.name).text)));
        const exportsAlias = !node.moduleSpecifier && named && clause.elements.some((el) => {
          const symbol = checker.getExportSpecifierLocalTargetSymbol(el);
          return imported.has(symbol) || namespaces.has(symbol);
        });
        if (reexportsProtected || exportsAlias) report("present-call", node, "禁止转出受保护 presenter");
        return;
      }
      if (ts.isIdentifier(node) && (node.parent.name !== node || ts.isShorthandPropertyAssignment(node.parent))) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        if (imported.has(symbol)) checkCall(node);
        if (namespaces.has(symbol)) {
          let receiver = node;
          while (receiver.parent && readExpressionWrapper(receiver.parent) && receiver.parent.expression === receiver) receiver = receiver.parent;
          const access = receiver.parent;
          if (ts.isPropertyAccessExpression(access) && access.expression === receiver) {
            if (PROTECTED_PRESENTERS.has(access.name.text)) checkCall(access);
          } else report("present-call", node, "禁止整体转交、解构或动态索引 presenter 命名空间");
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
    if (sf.text.includes("allValues") && sf.text.includes("knownSecrets")) checkDuplicateReadSecrets(sf, checker, report);
  }

  for (const ref of references) {
    if (ref.from !== READ_REDACT_FILE) continue;
    const forbidden = (file) => file && /^server\/(?:api|domain|paseo)(?:\/|$)/.test(path.posix.normalize(file));
    if (ref.isDynamic || forbidden(ref.target ?? ref.base) || forbidden(ref.blockedCandidate?.candidate)) {
      violations.push(`read-redact:boundary: ${ref.from}:${ref.line} 禁止动态引用或依赖 api/domain/paseo 层 (${ref.specifier ?? ref.kind})`);
    }
  }
}

function checkDuplicateReadSecrets(sf, checker, report) {
  // Recognize local aliases through ordinary merge syntax, not arbitrary
  // function calls. Each await ends the current dictionary snapshot interval.
  const values = new WeakMap();
  const bindings = new Map();
  function visit(node, clock) {
    if (ts.isFunctionLike(node)) clock = { tick: 0 };
    ts.forEachChild(node, (child) => visit(child, clock));
    if (ts.isAwaitExpression(node)) clock.tick++;
    const key = (value) => {
      const source = ts.isIdentifier(value) ? bindings.get(checker.getSymbolAtLocation(value)) : values.get(value);
      return source?.clock === clock && source.tick === clock.tick ? source.kind : 0;
    };
    let kind = 0;
    let merges;
    let mutated;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name, expression } = node.expression;
      if (name.text === "allValues") kind = 1;
      if (name.text === "knownSecrets") kind = 2;
      if (name.text === "concat") merges = [expression, ...node.arguments];
      if ((name.text === "push" || name.text === "unshift") && ts.isIdentifier(expression)) {
        mutated = checker.getSymbolAtLocation(expression);
        if (mutated && bindings.has(mutated)) merges = [expression, ...node.arguments];
      }
    } else if (ts.isArrayLiteralExpression(node)) merges = node.elements;
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Set") merges = node.arguments;
    else if (readExpressionWrapper(node) || ts.isSpreadElement(node)) kind = key(node.expression);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const symbol = checker.getSymbolAtLocation(node.name);
      if (symbol) bindings.set(symbol, { clock, tick: clock.tick, kind: key(node.initializer) });
    } else if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const symbol = checker.getSymbolAtLocation(node.left);
      const value = node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? key(node.right) : 0;
      if (symbol) bindings.set(symbol, { clock, tick: clock.tick, kind: value });
    }
    if (merges) {
      kind = merges.reduce((mask, part) => mask | key(part), 0);
      if (kind === 3) report("duplicate-secrets", node, "禁止同刻合并 allValues() 与 knownSecrets()");
      if (mutated) {
        bindings.set(mutated, { clock, tick: clock.tick, kind });
        return; // The expression returns a length, not the merged dictionary.
      }
    }
    if (kind) values.set(node, { clock, tick: clock.tick, kind });
  }
  visit(sf, { tick: 0 });
}

const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect"]);
const API_REQUESTS = new Set(["request", "requestText", "upload"]);
const REQUEST_GLOBALS = new Set(["window", "globalThis", "self"]);
const SHARE_OPTIONS = new Set(["method", "credentials", "cache", "headers"]);
const SHARE_HEADERS = new Map([
  ["x-folio-share-token", ["@shared/share-link", "SHARE_HEADER"]],
  ["x-folio-language", ["@shared/dto/common", "FOLIO_LANGUAGE_HEADER"]],
]);

function astMember(node) {
  node = unwrapAst(node);
  if (!node) return null;
  if (ts.isPropertyAccessExpression(node)) return { receiver: unwrapAst(node.expression), key: node.name.text };
  if (ts.isElementAccessExpression(node)) return { receiver: unwrapAst(node.expression), key: textValue(node.argumentExpression) };
  return null;
}

function importedBinding(decl) {
  if (!decl) return null;
  if (ts.isImportSpecifier(decl) && !decl.isTypeOnly && !decl.parent.parent.isTypeOnly) {
    return { module: decl.parent.parent.parent.moduleSpecifier.text, name: (decl.propertyName ?? decl.name).text };
  }
  if (ts.isNamespaceImport(decl) && !decl.parent.isTypeOnly) {
    return { module: decl.parent.parent.moduleSpecifier.text, name: "*" };
  }
  if (ts.isImportClause(decl) && !decl.isTypeOnly) {
    return { module: decl.parent.moduleSpecifier.text, name: "default" };
  }
  return null;
}

function checkClientEffectLanguage(texts, sourceFiles, violations) {
  const files = new Map();
  for (const file of sourceFiles) {
    if (file.startsWith("client/src/") && /\.(?:ts|tsx|js|jsx)$/.test(file)) {
      files.set(file, ts.createSourceFile(file, texts.get(file), ts.ScriptTarget.Latest, true));
    }
  }
  if (!files.size) return;
  const checker = bindSources(files, texts);
  for (const [file, sf] of files) {
    const candidates = clientLanguageEffects(file, sf, checker);
    const shareCount = candidates.filter(({ legacyShare }) => legacyShare).length;
    for (const { effect, legacyShare } of candidates) {
      if (legacyShare && shareCount === 1) continue;
      violations.push(`client-effect-language: ${file}:${nodeLine(sf, effect)} 网络请求 effect 不得依赖界面语言或翻译函数`);
    }
  }
}

function clientLanguageEffects(file, sf, checker) {
  const refs = new Map();
  const effects = [];
  const candidates = [];
  const binding = (node) => {
    if (!node || !ts.isIdentifier(node)) return undefined;
    return checker.getSymbolAtLocation(node)?.declarations?.find((decl) => decl.getSourceFile() === sf);
  };

  function isClientLib(module, name) {
    if (!module) return false;
    const local = module.startsWith("./") || module.startsWith("../")
      ? path.posix.normalize(path.posix.join(path.posix.dirname(file), module)) : module;
    const canonical = local.replace(/\.(?:ts|tsx|js|jsx)$/, "");
    return canonical === `@/lib/${name}` || canonical === `client/src/lib/${name}`;
  }

  function reactHook(node) {
    const callee = unwrapAst(node.expression);
    const member = astMember(callee);
    const target = member ? member.receiver : callee;
    if (!target || !ts.isIdentifier(target)) return null;
    const decl = binding(target);
    const imported = importedBinding(decl);
    if (member) {
      return ((imported?.module === "react" && ["*", "default"].includes(imported.name)) || (!decl && target.text === "React")) ? member.key : null;
    }
    return imported?.module === "react" ? imported.name : decl ? null : target.text;
  }

  function languageHook(node) {
    const callee = unwrapAst(node.expression);
    const member = astMember(callee);
    const target = member ? member.receiver : callee;
    if (!target || !ts.isIdentifier(target)) return null;
    const decl = binding(target);
    const imported = importedBinding(decl);
    if (member) return imported?.name === "*" && isClientLib(imported.module, "language") ? member.key : null;
    return isClientLib(imported?.module, "language") ? imported.name : decl ? null : target.text;
  }

  function localValue(node) {
    const seen = new Set();
    for (node = unwrapAst(node); node && !seen.has(node); node = unwrapAst(node)) {
      if (!ts.isIdentifier(node)) return node;
      const decl = binding(node);
      if (decl && ts.isFunctionDeclaration(decl)) return decl;
      if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return node;
      seen.add(node);
      node = decl.initializer;
    }
    return null;
  }

  function refOf(member) {
    if (member?.key !== "current") return null;
    const decl = binding(member.receiver);
    const init = decl && ts.isVariableDeclaration(decl) && callOf(decl.initializer);
    return init && reactHook(init) === "useRef" ? decl : null;
  }

  // Resolve executable callback values, not unrelated functions declared nearby.
  function visitCallbacks(node, visit, throughRef, seen = new Set()) {
    node = localValue(node);
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (fnNode(node)) {
      visit(node, throughRef);
    } else if (ts.isCallExpression(node)) {
      const hook = reactHook(node);
      if (hook === "useCallback") visitCallbacks(node.arguments[0], visit, throughRef, seen);
      if (hook === "useMemo") {
        visitCallbacks(node.arguments[0], (factory, viaRef) => {
          if (!factory.body) return;
          function returned(node) {
            if (ts.isReturnStatement(node)) visitCallbacks(node.expression, visit, viaRef, seen);
            else if (!fnNode(node)) ts.forEachChild(node, returned);
          }
          if (ts.isBlock(factory.body)) returned(factory.body);
          else visitCallbacks(factory.body, visit, viaRef, seen);
        }, throughRef, seen);
      }
    } else {
      const ref = refOf(astMember(node));
      for (const target of refs.get(ref) ?? []) visitCallbacks(target, visit, true, seen);
    }
  }

  function collectLanguage(node, sources, seen) {
    node = unwrapAst(node);
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const decl = binding(node);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = callOf(decl.initializer);
        const hook = init && languageHook(init);
        if (hook === "useLanguage" || hook === "useTranslator") sources.add(decl);
        else if (init && ["useCallback", "useMemo"].includes(reactHook(init))) collectLanguage(init.arguments[1], sources, seen);
        else collectLanguage(decl.initializer, sources, seen);
      } else if (node.text === "language" || node.text === "t") {
        sources.add(decl ?? node);
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) collectLanguage(element, sources, seen);
    } else if (ts.isSpreadElement(node)) {
      collectLanguage(node.expression, sources, seen);
    } else if (ts.isCallExpression(node)) {
      const hook = languageHook(node);
      if (hook === "useLanguage" || hook === "useTranslator") sources.add(node);
    }
  }

  function networkKind(node, member) {
    const callee = unwrapAst(node.expression);
    if (ts.isNewExpression(node)) {
      return ts.isIdentifier(callee) && ["XMLHttpRequest", "EventSource"].includes(callee.text) && !binding(callee) ? "constructor" : null;
    }
    if (isName(callee, "fetch") && !binding(callee)) return "fetch";
    if (!member || !ts.isIdentifier(member.receiver)) return null;
    const decl = binding(member.receiver);
    if (member.key === "fetch" && !decl && REQUEST_GLOBALS.has(member.receiver.text)) return "global-fetch";
    const imported = importedBinding(decl);
    if (API_REQUESTS.has(member.key) && ((!decl && member.receiver.text === "api") ||
      (imported?.name === "api" && isClientLib(imported.module, "api")))) return "api";
    return null;
  }

  function reachableRequests(callback) {
    const seen = new Set();
    const throughRefs = new Set();
    const calls = new Map();
    // Follow local call edges once per (callback, through-ref) pair, including cycles.
    function scan(fn, throughRef) {
      if (!fn?.body) return;
      const visits = throughRef ? throughRefs : seen;
      if (visits.has(fn)) return;
      visits.add(fn);
      if (!ts.isBlock(fn.body)) visitCallbacks(fn.body, scan, throughRef);
      function visit(node) {
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const member = astMember(node.expression);
          const kind = networkKind(node, member);
          if (kind) calls.set(node, { kind, throughRef: throughRef || !!calls.get(node)?.throughRef });
          visitCallbacks(node.expression, scan, throughRef);
          for (const argument of node.arguments ?? []) visitCallbacks(argument, scan, throughRef);
        }
        if (ts.isReturnStatement(node)) visitCallbacks(node.expression, scan, throughRef);
        if (!fnNode(node)) ts.forEachChild(node, visit);
      }
      visit(fn.body);
    }
    visitCallbacks(callback, scan, false);
    return calls;
  }

  walkAst(sf, (node) => {
    if (ts.isCallExpression(node) && EFFECT_HOOKS.has(reactHook(node))) effects.push(node);
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const ref = refOf(astMember(node.left));
    if (!ref) return;
    if (!refs.has(ref)) refs.set(ref, new Set());
    refs.get(ref).add(node.right);
  });

  for (const effect of effects) {
    const deps = localValue(effect.arguments[1]);
    if (!deps || !ts.isArrayLiteralExpression(deps)) continue;
    const sources = new Set();
    collectLanguage(deps, sources, new Set());
    if (!sources.size) continue;
    const calls = reachableRequests(effect.arguments[0]);
    if (!calls.size) continue;
    const legacyShare = file === "client/src/views/share-page.tsx" && reactHook(effect) === "useEffect" &&
      calls.size === 1 && sources.size === 1 && isLegacyShareGet(calls, deps, sources);
    candidates.push({ effect, legacyShare });
  }
  return candidates;

  function isLegacyShareGet(calls, deps, sources) {
    const [language] = sources;
    if (!ts.isVariableDeclaration(language)) return false;
    const init = callOf(language.initializer);
    if (!init || languageHook(init) !== "useLanguage" || !deps.elements.some((dep) => binding(unwrapAst(dep)) === language) ||
      deps.elements.some((dep) => isName(unwrapAst(dep), "t"))) return false;
    const [[request, { kind, throughRef }]] = calls;
    if (kind !== "fetch" || throughRef || request.arguments.length !== 2 || request.arguments.some(ts.isSpreadElement) ||
      textValue(request.arguments[0]) !== "/api/share") return false;
    const options = unwrapAst(request.arguments[1]);
    if (!ts.isObjectLiteralExpression(options)) return false;
    const values = new Map();
    for (const field of options.properties) {
      if (!ts.isPropertyAssignment(field)) return false;
      const key = keyName(field.name);
      if (!SHARE_OPTIONS.has(key) || values.has(key)) return false;
      values.set(key, field.initializer);
    }
    if (textValue(values.get("credentials")) !== "omit" ||
      (values.has("method") && textValue(values.get("method"))?.toUpperCase() !== "GET") ||
      (values.has("cache") && textValue(values.get("cache")) === null)) return false;

    const headers = unwrapAst(values.get("headers"));
    if (!headers || !ts.isObjectLiteralExpression(headers) || headers.properties.length !== SHARE_HEADERS.size) return false;
    const used = new Set();
    for (const field of headers.properties) {
      if (!ts.isPropertyAssignment(field)) return false;
      const computed = ts.isComputedPropertyName(field.name);
      const imported = computed && importedBinding(binding(field.name.expression));
      const key = computed
        ? [...SHARE_HEADERS].find(([, [module, name]]) => imported?.module === module && imported.name === name)?.[0]
        : keyName(field.name)?.toLowerCase();
      if (!SHARE_HEADERS.has(key) || used.has(key) || !imported) return false;
      if (key === "x-folio-language" && binding(unwrapAst(field.initializer)) !== language) return false;
      used.add(key);
    }
    return true;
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