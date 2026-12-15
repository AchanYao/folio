// Read-only architecture metrics. Prints one JSON document to stdout and does not
// write files, touch business data, or participate in npm run check.
//
// Line counts use String.split("\n").length. A file that ends in a newline therefore
// includes one trailing empty element. That is the count that reproduces the
// published sizes (workflow.ts 4760 at 3304053, not wc -l's 4759).
//
// Source is client/, server/, shared/, cli/ plus the two TypeScript configs named
// by tsconfig.json (vite.config.ts, vitest.config.ts). tests/ and scripts/ are
// excluded. eslint.config.js is not in that set. At the two published commits it
// is the same length as vite.config.ts, so swapping those two files would not
// change the total; this script does not do that swap.
//
// Test file count is only *.test.ts / *.test.tsx. Test line count includes every
// code file under tests/, helpers included.
//
// Import edges are static import/export specifiers, require(), and import(),
// including type-only imports and a `} from "..."` continuation line. Resolution
// follows relative paths, the @/ and @shared/ aliases, and a .js suffix mapped
// onto .ts/.tsx/.mjs. Unresolved CSS and packages are not nodes.
//
// Route modules are every server/api/** module plus top-level server files that
// export mount* or server/app.ts. Service files are the other top-level server
// files except the composition roots main.ts and open.ts. domain → api/present
// counts domain imports of any route module (the human API, the agent API, and
// the DTO presenters under server/api/present.ts).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const SOURCE_ROOTS = ["client", "server", "shared", "cli"];
const SOURCE_CONFIGS = ["vite.config.ts", "vitest.config.ts"];
export const HELPER_NAMES = ["text", "requiredRunId", "parseStatus", "optionalId", "optionalText", "stringList"];
const COMPOSITION = new Set(["server/main.ts", "server/open.ts"]);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");

function readRoot(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return defaultRoot;
  const value = argv[flag + 1];
  if (!value) throw new Error("arch-metrics: --root needs a directory");
  return value;
}

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "data" || entry.name === "coverage") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (CODE_EXT.has(path.extname(entry.name))) out.push(full);
  }
}

function repoPath(root, full) {
  return path.relative(root, full).split(path.sep).join("/");
}

export function loadTexts(root, options = {}) {
  const includeTests = options.includeTests !== false;
  const fulls = [];
  for (const dir of SOURCE_ROOTS) {
    const abs = path.join(root, dir);
    if (statSync(abs, { throwIfNoEntry: false })?.isDirectory()) walk(abs, fulls);
  }
  if (includeTests) {
    const tests = path.join(root, "tests");
    if (statSync(tests, { throwIfNoEntry: false })?.isDirectory()) walk(tests, fulls);
  }
  for (const file of SOURCE_CONFIGS) {
    const abs = path.join(root, file);
    if (statSync(abs, { throwIfNoEntry: false })?.isFile()) fulls.push(abs);
  }
  const texts = new Map();
  for (const full of fulls) texts.set(repoPath(root, full), readFileSync(full, "utf8"));
  return texts;
}

export function lineCount(text) {
  return text.split("\n").length;
}

export function isSource(file) {
  if (file.startsWith("tests/") || file.startsWith("scripts/")) return false;
  if (SOURCE_CONFIGS.includes(file)) return true;
  return SOURCE_ROOTS.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

function isTestCode(file) {
  return file.startsWith("tests/");
}

function isNamedTest(file) {
  const base = path.posix.basename(file);
  return isTestCode(file) && (base.endsWith(".test.ts") || base.endsWith(".test.tsx"));
}

export function stripForIdentifiers(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/.*$/gm, (_match, lead) => lead)
    .replace(/`(?:\\[\s\S]|[^\\`])*`/g, (literal) => literal.replace(/[^\n]/g, " "))
    .replace(/'(?:\\.|[^'\n])*'/g, (literal) => " ".repeat(literal.length))
    .replace(/"(?:\\.|[^"\n])*"/g, (literal) => " ".repeat(literal.length));
}

function lineNumber(text, index) {
  return text.slice(0, index).split("\n").length;
}

function resolveSpecifier(fromFile, spec, texts) {
  let base;
  if (spec.startsWith("@shared/")) base = `shared/${spec.slice("@shared/".length)}`;
  else if (spec.startsWith("@/")) base = `client/src/${spec.slice("@/".length)}`;
  else if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  else return null;
  const ext = path.posix.extname(base);
  const candidates = [base];
  if (!ext) candidates.push(`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`);
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mjs`, `${stem}.d.ts`);
  }
  if (base.endsWith(".mjs")) candidates.push(`${base.slice(0, -4)}.ts`);
  for (const candidate of candidates) if (texts.has(candidate)) return candidate;
  return { unresolved: spec };
}

const specifierRe = /(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
const continuedFromRe = /^\s*\}\s*from\s+["']([^"']+)["']/;

export function importEdges(texts, sourceFiles) {
  const edges = [];
  const unresolved = [];
  for (const file of sourceFiles) {
    const lines = texts.get(file).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const specs = [];
      specifierRe.lastIndex = 0;
      let match;
      while ((match = specifierRe.exec(line))) specs.push(match[1] || match[2] || match[3]);
      if (specs.length === 0) {
        const continued = line.match(continuedFromRe);
        if (continued) specs.push(continued[1]);
      }
      for (const spec of specs) {
        const target = resolveSpecifier(file, spec, texts);
        if (!target) continue;
        if (target.unresolved) unresolved.push({ file, line: i + 1, specifier: target.unresolved });
        else if (target !== file) edges.push({ from: file, to: target, line: i + 1, specifier: spec });
      }
    }
  }
  edges.sort(compareEdge);
  unresolved.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.specifier.localeCompare(b.specifier));
  return { edges, unresolved };
}

function compareEdge(a, b) {
  return a.from.localeCompare(b.from) || a.line - b.line || (a.to ?? "").localeCompare(b.to ?? "") || (a.specifier ?? "").localeCompare(b.specifier ?? "");
}

export function stronglyConnected(nodes, edges) {
  const adjacent = new Map(nodes.map((node) => [node, []]));
  for (const edge of edges) adjacent.get(edge.from)?.push(edge.to);
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  let next = 0;
  function visit(node) {
    index.set(node, next);
    low.set(node, next);
    next += 1;
    stack.push(node);
    onStack.add(node);
    for (const nextNode of adjacent.get(node) ?? []) {
      if (!index.has(nextNode)) {
        visit(nextNode);
        low.set(node, Math.min(low.get(node), low.get(nextNode)));
      } else if (onStack.has(nextNode)) low.set(node, Math.min(low.get(node), index.get(nextNode)));
    }
    if (low.get(node) === index.get(node)) {
      const members = [];
      let item;
      do {
        item = stack.pop();
        onStack.delete(item);
        members.push(item);
      } while (item !== node);
      if (members.length > 1) components.push(members.sort());
    }
  }
  for (const node of nodes) if (!index.has(node)) visit(node);
  components.sort((a, b) => a[0].localeCompare(b[0]));
  return components.map((members) => ({ size: members.length, members }));
}

function isTopServer(file) {
  return file.startsWith("server/") && !file.slice("server/".length).includes("/");
}

// The human and agent API layers plus the DTO presenters live under server/api/**;
// every module there is route layer, including context/helper files, so domain and
// service code cannot reach into it.
function isRouteModule(file, text) {
  if (file.startsWith("server/api/")) return true;
  return isTopServer(file) && (file === "server/app.ts" || /export\s+function\s+mount[A-Za-z0-9_]*/.test(text));
}

function isServiceFile(file, text) {
  return isTopServer(file) && !COMPOSITION.has(file) && !isRouteModule(file, text);
}

function isDomain(file) {
  return file.startsWith("server/domain/");
}

function isDomainPort(file) {
  return file.startsWith("server/domain/ports/");
}

function isPaseo(file) {
  return file.startsWith("server/paseo/");
}

export function classifyEdges(texts, edges) {
  const domainToPaseo = [];
  const domainToApiPresent = [];
  const serviceToRouteModule = [];
  const paseoToDomain = [];
  for (const edge of edges) {
    const targetText = texts.get(edge.to) ?? "";
    const route = isRouteModule(edge.to, targetText);
    const present = edge.to === "server/present.ts";
    if (isDomain(edge.from) && isPaseo(edge.to)) domainToPaseo.push(edge);
    if (isDomain(edge.from) && (present || route)) domainToApiPresent.push(edge);
    // Adapters implement domain/ports. Any other paseo -> domain edge stays illegal.
    if (isPaseo(edge.from) && isDomain(edge.to) && !isDomainPort(edge.to)) paseoToDomain.push(edge);
    if (isServiceFile(edge.from, texts.get(edge.from) ?? "") && route) serviceToRouteModule.push(edge);
  }
  return { domainToPaseo, domainToApiPresent, serviceToRouteModule, paseoToDomain };
}

function publicEdge(edge) {
  return { from: edge.from, to: edge.to, line: edge.line, specifier: edge.specifier };
}

export function duplicateHelpers(texts, sourceFiles) {
  const helpers = Object.fromEntries(HELPER_NAMES.map((name) => [name, []]));
  const pattern = new RegExp(`(?:^|\\n)(?:export\\s+)?(?:async\\s+)?function\\s+(${HELPER_NAMES.join("|")})\\s*\\(`, "g");
  for (const file of sourceFiles) {
    const text = texts.get(file);
    const stripped = stripForIdentifiers(text);
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(stripped))) {
      const keyword = match.index + match[0].search(/function\s+/);
      helpers[match[1]].push({
        file,
        line: lineNumber(text, keyword),
        bodySha256: createHash("sha256").update(functionBody(text, match.index) ?? "").digest("hex"),
      });
    }
  }
  return helpers;
}

function functionBody(text, index) {
  const open = text.indexOf("{", index);
  if (open < 0) return null;
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

const declarationRe = /export\s+(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\s*\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)|export\s+type\s*\{([^}]+)\}|export\s*\{([^}]+)\}/g;

function exportedDeclarations(stripped, sourceFiles) {
  const grouped = new Map();
  for (const file of sourceFiles) {
    const text = stripped.get(file);
    declarationRe.lastIndex = 0;
    let match;
    while ((match = declarationRe.exec(text))) {
      const names = match[1] ? [match[1]] : namesFromClause(match[2] || match[3]);
      const line = lineNumber(text, match.index);
      for (const name of names) {
        const key = `${file}#${name}`;
        const item = grouped.get(key) ?? { file, name, line, declarations: 0 };
        item.declarations += 1;
        grouped.set(key, item);
      }
    }
  }
  return [...grouped.values()];
}

function namesFromClause(clause) {
  const names = [];
  for (const part of clause.split(",")) {
    const piece = part.trim().replace(/^type\s+/, "");
    if (!piece) continue;
    const name = piece.split(/\s+as\s+/).pop().trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
  }
  return names;
}

function zeroReferenceExports(stripped, sourceFiles, scanFiles) {
  const zero = [];
  for (const item of exportedDeclarations(stripped, sourceFiles)) {
    const pattern = new RegExp(`\\b${item.name}\\b`, "g");
    let own = 0;
    let elsewhere = 0;
    for (const file of scanFiles) {
      const text = stripped.get(file);
      let count = 0;
      pattern.lastIndex = 0;
      while (pattern.exec(text)) count += 1;
      if (file === item.file) own += count;
      else elsewhere += count;
    }
    if (Math.max(0, own - item.declarations) === 0 && elsewhere === 0) {
      zero.push({ file: item.file, name: item.name, line: item.line });
    }
  }
  zero.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  return zero;
}

function processEnvFiles(texts, sourceFiles) {
  const files = [];
  for (const file of sourceFiles) {
    const text = texts.get(file);
    const occurrences = [...text.matchAll(/\bprocess\.env\b/g)].length;
    if (occurrences === 0) continue;
    const lines = text.split("\n").filter((line) => /\bprocess\.env\b/.test(line)).length;
    files.push({ file, occurrences, lines });
  }
  return files;
}

function countMatches(texts, files, pattern) {
  let count = 0;
  for (const file of files) count += [...texts.get(file).matchAll(pattern)].length;
  return count;
}

function hanLineFiles(texts, files) {
  const listed = [];
  let lines = 0;
  for (const file of files) {
    let count = 0;
    for (const line of texts.get(file).split("\n")) if (/\p{Script=Han}/u.test(line)) count += 1;
    if (count > 0) listed.push({ file, lines: count });
    lines += count;
  }
  return { lines, files: listed };
}

function metrics(root) {
  const texts = loadTexts(root, { includeTests: true });
  const files = [...texts.keys()].sort();
  const sourceFiles = files.filter(isSource);
  const testCode = files.filter(isTestCode);
  const namedTests = files.filter(isNamedTest);
  const stripped = new Map([...texts].map(([file, text]) => [file, stripForIdentifiers(text)]));
  const { edges, unresolved } = importEdges(texts, sourceFiles);
  const layers = classifyEdges(texts, edges);
  const serverShared = sourceFiles.filter((file) => file.startsWith("server/") || file.startsWith("shared/"));
  // Feature catalogs are interface copy, same as the aggregator. Leaving them in
  // this total would hide the non-catalog Han lines S51 measures.
  const clientMessageCatalog = (file) => file === "client/src/lib/messages.ts"
    || /^client\/src\/features\/[^/]+\/messages\.ts$/.test(file);
  const clientOutsideMessages = sourceFiles.filter((file) => file.startsWith("client/") && !clientMessageCatalog(file));
  const focus = ["client/src/views/schedules.tsx", "client/src/views/templates.tsx", "client/src/views/events.tsx"];
  const clientCjk = hanLineFiles(texts, clientOutsideMessages);
  return {
    scope: {
      root,
      source: "client, server, shared, cli, vite.config.ts, vitest.config.ts; not tests, scripts, or eslint.config.js",
      lineCount: "split on \\n, so a trailing newline counts as one extra empty element",
      testFiles: "*.test.ts and *.test.tsx only",
      testLines: "every code file under tests/, including helpers",
      imports: "static import/export, require, import(), type imports, and a continued `} from` line; .js maps to .ts/.tsx/.mjs",
      routeModule: "every server/api/** module, plus top-level server files exporting mount* and server/app.ts",
      serviceFile: "other top-level server files, excluding server/main.ts and server/open.ts",
      zeroReference: "exported name with no other identifier hit in source or tests after comment and string blanking; not a deletion list",
      processEnv: "occurrences of the identifier process.env in source text; values are not read",
      cjk: "source lines containing a character in Unicode Script=Han, including comments",
    },
    source: {
      files: sourceFiles.length,
      lines: sourceFiles.reduce((sum, file) => sum + lineCount(texts.get(file)), 0),
      over800: sourceFiles
        .map((file) => ({ file, lines: lineCount(texts.get(file)) }))
        .filter((item) => item.lines > 800)
        .sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file)),
    },
    tests: {
      files: namedTests.length,
      lines: testCode.reduce((sum, file) => sum + lineCount(texts.get(file)), 0),
      codeFiles: testCode.length,
    },
    cycles: stronglyConnected(sourceFiles, edges),
    edges: {
      domainToPaseo: layers.domainToPaseo.map(publicEdge),
      domainToApiPresent: layers.domainToApiPresent.map(publicEdge),
      serviceToRouteModule: layers.serviceToRouteModule.map(publicEdge),
      paseoToDomain: layers.paseoToDomain.map(publicEdge),
    },
    duplicateHelpers: duplicateHelpers(texts, sourceFiles),
    zeroReferenceExports: zeroReferenceExports(stripped, sourceFiles, files.filter((file) => isSource(file) || isTestCode(file))),
    processEnv: { files: processEnvFiles(texts, sourceFiles) },
    errors: { newHttpError: countMatches(texts, sourceFiles, /\bnew\s+HttpError\b/g) },
    cjk: {
      serverSharedLines: hanLineFiles(texts, serverShared).lines,
      clientOutsideMessagesLines: clientCjk.lines,
      clientFocus: focus.map((file) => ({ file, lines: clientCjk.files.find((item) => item.file === file)?.lines ?? 0 })),
    },
    unresolvedRelativeImports: unresolved,
    limitations: [
      "Regex import scan misses specifiers built by concatenation and can mistake a similar string for an import.",
      "Side-effect CSS imports such as client/src/main.tsx → ./styles.css stay unresolved and are not graph nodes.",
      "Zero-reference candidates are not typechecked. A name used only through a namespace object or a string is still counted as unreferenced. Do not delete from this list alone.",
      "process.env counts identifier occurrences, not lines. cli/folio.ts has two occurrences on one line, so its line count is one lower than its occurrence count. The file total is the published metric.",
      "Duplicate-helper counts are top-level function declarations of those six names. Arrow copies, methods, and nearby names such as textReason are not copies.",
      "The published prose counted templates.tsx as 139 Han lines and events.tsx as 108. This Han-line rule measures 137 and 107 at both 3304053 and b56525f, while the client total outside messages.ts stays 428. The two per-file prose figures are not reproduced.",
      "Exports used only inside their own file, or only from tests, were described as 108 and 29 at 3304053. This identifier rule does not reproduce those two buckets, so they are omitted rather than copied.",
      "eslint.config.js and vite.config.ts have the same split-line length at the published commits. The total cannot prove which of those files the original counter included. This script follows tsconfig.json and includes vite.config.ts, not eslint.config.js.",
    ],
  };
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

if (isDirectRun()) {
  const root = path.resolve(readRoot(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(metrics(root), null, 2)}\n`);
}
