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
// Import edges come from TypeScript syntax, including type-only references.
// Resolution follows relative paths, project aliases, and code suffix fallbacks.
// JSON files are leaves; other assets and packages are not graph nodes.
//
// Route modules are every server/api/** module plus top-level server files that
// export mount* or server/app.ts. Service files are the other top-level server
// files except the composition roots main.ts and open.ts. domain → api/present
// counts domain imports of any route module (the human API, the agent API, and
// the DTO presenters under server/api/present.ts).

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCRIPT_KIND = new Map([
  [".ts", ts.ScriptKind.TS], [".mts", ts.ScriptKind.TS], [".cts", ts.ScriptKind.TS],
  [".tsx", ts.ScriptKind.TSX], [".jsx", ts.ScriptKind.JSX],
  [".js", ts.ScriptKind.JS], [".mjs", ts.ScriptKind.JS], [".cjs", ts.ScriptKind.JS],
]);
const SKIP_BASENAMES = new Set([".git", "node_modules"]);
const SKIP_REL_DIRS = new Set(["dist", "cli/dist", "data", "coverage"]);
const SOURCE_ROOTS = ["client", "server", "shared", "cli"];
const SOURCE_CONFIGS = ["vite.config.ts", "vitest.config.ts"];
export const HELPER_NAMES = [
  "text", "requiredRunId", "parseStatus", "optionalId", "optionalText", "stringList",
  "optionalRequiredText", "optionalNextAction", "artifactHref",
];
const COMPOSITION = new Set(["server/main.ts", "server/open.ts"]);
const STORE_ALLOWED_LEAVES = new Set([
  "server/crypto.ts",
  "server/errors.ts",
  "server/redact.ts",
  "server/observability/index.ts",
  "server/observability/logging.ts",
]);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");

function readRoot(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return defaultRoot;
  const value = argv[flag + 1];
  if (!value) throw new Error("arch-metrics: --root needs a directory");
  return value;
}

function repoPath(root, full) {
  return path.relative(root, full).split(path.sep).join("/");
}

function isExcludedRelPath(rel) {
  const parts = rel.split("/");
  return parts.some((part) => SKIP_BASENAMES.has(part))
    || SKIP_REL_DIRS.has(parts[0]) || SKIP_REL_DIRS.has(`${parts[0]}/${parts[1]}`);
}

function visitEntry(root, rel, entry, texts, untrustedEntries) {
  if (isExcludedRelPath(rel)) return;
  const abs = path.join(root, rel);
  const code = SCRIPT_KIND.has(path.posix.extname(rel));
  if (entry.isFile()) {
    if (code) texts.set(rel, readFileSync(abs, "utf8"));
    return;
  }
  if (entry.isSymbolicLink()) {
    if (code) untrustedEntries.push({ path: rel, kind: "symlink" });
    else {
      try {
        if (statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
          untrustedEntries.push({ path: rel, kind: "symlink-dir" });
        }
      } catch (error) {
        if (error.code !== "ENOTDIR") untrustedEntries.push({ path: rel, kind: "untrusted" });
      }
    }
    return;
  }
  if (code) untrustedEntries.push({ path: rel, kind: entry.isDirectory() ? "dir" : "non-file" });
  if (entry.isDirectory()) walk(root, rel, texts, untrustedEntries);
}

function walk(root, dir, texts, untrustedEntries) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    visitEntry(root, dir ? `${dir}/${entry.name}` : entry.name, entry, texts, untrustedEntries);
  }
}

export function loadRepoCodeInventory(root) {
  const texts = new Map();
  const untrustedEntries = [];
  const rootReal = realpathSync(root);
  walk(root, "", texts, untrustedEntries);
  return { texts, untrustedEntries, rootReal };
}

function loadMetricsTexts(root) {
  const texts = new Map();
  const untrustedEntries = [];
  for (const rel of [...SOURCE_ROOTS, ...SOURCE_CONFIGS, "tests"]) {
    const entry = lstatSync(path.join(root, rel), { throwIfNoEntry: false });
    if (entry) visitEntry(root, rel, entry, texts, untrustedEntries);
  }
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

function stripQueryAndHash(specifier) {
  const delimiter = specifier.search(/[?#]/);
  return delimiter === -1 ? specifier : specifier.slice(0, delimiter);
}

function resolveLocalBase(from, specifier) {
  let base;
  if (specifier.startsWith("@shared/")) base = path.posix.join("shared", specifier.slice("@shared/".length));
  else if (specifier.startsWith("@/")) base = path.posix.join("client/src", specifier.slice("@/".length));
  else if (specifier.startsWith(".")) base = path.posix.join(path.posix.dirname(from), specifier);
  else return null;
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

function outsideRepo(rel) {
  return !rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)
    || (path.sep === "\\" && rel.includes("\\"));
}

export function inspectRepoPath(root, rel) {
  if (outsideRepo(rel)) return "outside";
  rel = path.posix.normalize(rel);
  if (outsideRepo(rel)) return "outside";
  let leaf;
  try {
    leaf = lstatSync(path.join(root, rel));
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : "untrusted";
  }
  if (leaf.isSymbolicLink()) return "symlink";
  try {
    for (let parent = path.posix.dirname(rel); parent !== "."; parent = path.posix.dirname(parent)) {
      if (lstatSync(path.join(root, parent)).isSymbolicLink()) return "symlink";
    }
  } catch {
    return "untrusted";
  }
  if (isExcludedRelPath(rel)) return "excluded";
  return leaf.isDirectory() ? "dir" : leaf.isFile() ? "file" : "non-file";
}

export function resolveRealRepoFile(root, rootReal, base, { requireJson = false } = {}) {
  if (!root || outsideRepo(base)) return null;
  base = path.posix.normalize(base);
  if (outsideRepo(base) || isExcludedRelPath(base)) return null;
  const abs = path.join(root, base);
  try {
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) return null;
    const rel = repoPath(rootReal, realpathSync(abs));
    return outsideRepo(rel) || isExcludedRelPath(rel) || (requireJson && !rel.endsWith(".json")) ? null : rel;
  } catch {
    return null;
  }
}

const BARE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".cjs", ".cts", ".json"];
const SUFFIX_FALLBACKS = new Map([
  [".js", [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".jsx", ".d.ts"]],
  [".jsx", [".tsx", ".ts", ".d.ts"]],
  [".mjs", [".mts", ".ts", ".d.mts", ".d.ts"]],
  [".cjs", [".cts", ".ts", ".d.cts", ".d.ts"]],
]);

function* codeCandidates(base, ext) {
  if (ext) {
    yield base;
    const fallbacks = SUFFIX_FALLBACKS.get(ext);
    if (fallbacks) {
      const stem = base.slice(0, -ext.length);
      for (const suffix of fallbacks) yield stem + suffix;
    }
  } else {
    for (const suffix of BARE_EXTENSIONS) yield base + suffix;
    for (const suffix of BARE_EXTENSIONS) yield `${base}/index${suffix}`;
  }
}

function resolveSpecifier(ref, texts, root, rootReal) {
  const { base, cleanSpecifier, specifier } = ref;
  const ext = path.posix.extname(base);
  if (ext === ".json" && cleanSpecifier === specifier) {
    ref.target = resolveRealRepoFile(root, rootReal, base, { requireJson: true });
    return;
  }
  if (ext && !SCRIPT_KIND.has(ext)) return;
  if (!ext) {
    const status = inspectRepoPath(root, base);
    if (status !== "missing" && status !== "dir") {
      ref.blockedCandidate = { candidate: base, status };
      return;
    }
  }
  for (const candidate of codeCandidates(base, ext)) {
    if (texts.has(candidate)) {
      ref.target = candidate;
      return;
    }
    const status = inspectRepoPath(root, candidate);
    if (status !== "missing") {
      ref.blockedCandidate = { candidate, status };
      return;
    }
  }
}

function compareEdge(a, b) {
  return a.from.localeCompare(b.from) || a.line - b.line || (a.to ?? "").localeCompare(b.to ?? "") || (a.specifier ?? "").localeCompare(b.specifier ?? "");
}

function unwrapExpression(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

function staticSpecifier(node) {
  const expr = unwrapExpression(node);
  return expr && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) ? expr.text : null;
}

function builtinOrigin(specifier) {
  if (specifier === "node:module" || specifier === "module") return "module";
  if (specifier === "node:process" || specifier === "process") return "process";
  return null;
}

const members = new Map([
  ["globalThis.process", "process"], ["process.getBuiltinModule", "getBuiltinModule"],
  ["module.createRequire", "createRequire"], ["cjs-module.require", "cjs-require"],
  ["import-meta.resolve", "import-meta-resolve"], ["cjs-require.resolve", "require-resolve"],
  ["require.resolve", "create-resolve"],
]);
const ambientScope = { parent: null, names: new Map([
  ["globalThis", "globalThis"], ["process", "process"], ["require", "cjs-require"], ["module", "cjs-module"],
]) };

function lookup(scope, name) {
  for (; scope; scope = scope.parent) if (scope.names.has(name)) return scope.names.get(name);
  return null;
}

function originOf(node, scope) {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (ts.isIdentifier(expr)) return lookup(scope, expr.text);
  if (ts.isMetaProperty(expr) && expr.keywordToken === ts.SyntaxKind.ImportKeyword) return "import-meta";
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const prop = ts.isPropertyAccessExpression(expr) ? expr.name.text : staticSpecifier(expr.argumentExpression);
    return members.get(`${originOf(expr.expression, scope)}.${prop}`) ?? null;
  }
  if (ts.isAwaitExpression(expr)) {
    const call = unwrapExpression(expr.expression);
    if (ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword) {
      return builtinOrigin(staticSpecifier(call.arguments[0]));
    }
  }
  if (ts.isCallExpression(expr)) {
    const callee = originOf(expr.expression, scope);
    if (callee === "createRequire") return "require";
    if (callee === "cjs-require" || callee === "require" || callee === "getBuiltinModule") {
      return builtinOrigin(staticSpecifier(expr.arguments[0]));
    }
  }
  return null;
}

function declareOnly(node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
}

function isBlockScoped(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) !== 0;
}

function bindPattern(scope, name, origin, onMember) {
  if (ts.isIdentifier(name)) {
    scope.names.set(name.text, origin);
    return;
  }
  for (const element of name.elements) {
    if (!ts.isBindingElement(element)) continue;
    const property = element.propertyName ?? element.name;
    const key = ts.isIdentifier(property) ? property.text : staticSpecifier(property);
    const tag = !element.dotDotDotToken && !element.initializer && ts.isObjectBindingPattern(name)
      ? members.get(`${origin}.${key}`) ?? null : null;
    if (tag) onMember?.(element, tag);
    bindPattern(scope, element.name, tag);
  }
}

function bindImport(node, scope) {
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
    const expr = ts.isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression : null;
    scope.names.set(node.name.text, builtinOrigin(staticSpecifier(expr)));
  }
  if (!ts.isImportDeclaration(node) || !node.importClause || node.importClause.isTypeOnly) return;
  const { name, namedBindings } = node.importClause;
  const origin = builtinOrigin(staticSpecifier(node.moduleSpecifier));
  if (name) scope.names.set(name.text, origin);
  if (!namedBindings) return;
  if (ts.isNamespaceImport(namedBindings)) scope.names.set(namedBindings.name.text, origin);
  else for (const member of namedBindings.elements) {
    if (member.isTypeOnly) continue;
    const property = (member.propertyName ?? member.name).text;
    scope.names.set(member.name.text, property === "default" ? origin : members.get(`${origin}.${property}`) ?? null);
  }
}

function prebindStatements(statements, scope) {
  for (const node of statements) {
    if (declareOnly(node)) continue;
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) bindImport(node, scope);
    else if ((ts.isFunctionDeclaration(node) && node.body) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) {
      if (node.name) scope.names.set(node.name.text, null);
    } else if (ts.isVariableStatement(node) && isBlockScoped(node.declarationList)) {
      for (const declaration of node.declarationList.declarations) bindPattern(scope, declaration.name, null);
    }
  }
}

function hoistVars(node, scope) {
  if (ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node) || ts.isModuleBlock(node) || declareOnly(node)) return;
  if (ts.isVariableDeclarationList(node) && !isBlockScoped(node)) {
    for (const declaration of node.declarations) bindPattern(scope, declaration.name, null);
  }
  ts.forEachChild(node, (child) => hoistVars(child, scope));
}

function directCallee(node) {
  let outer = node;
  while (outer.parent?.expression === outer && unwrapExpression(outer.parent) === node) outer = outer.parent;
  return outer.parent && ts.isCallExpression(outer.parent) && outer.parent.expression === outer;
}

function extractModuleReferences(sf) {
  const references = [];
  const accesses = [];
  const deferred = [];
  const fileScope = { parent: ambientScope, names: new Map() };
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const addReference = (node, argument, kind, isResolve = false) => {
    const specifier = staticSpecifier(argument);
    const cleanSpecifier = specifier === null ? null : stripQueryAndHash(specifier);
    const base = cleanSpecifier === null ? null : resolveLocalBase(sf.fileName, cleanSpecifier);
    references.push({
      from: sf.fileName, line: lineOf(unwrapExpression(argument) ?? node), kind, specifier, cleanSpecifier,
      isResolve, isDynamic: specifier === null, isLocal: base !== null, base, target: null, blockedCandidate: null,
    });
  };
  const addAccess = (node, kind) => {
    const line = lineOf(node);
    if (!accesses.some((access) => access.kind === kind && access.line === line)) {
      accesses.push({ from: sf.fileName, line, kind });
    }
  };
  const resolverAccess = (node, tag) => {
    if (tag === "import-meta-resolve") addAccess(node, "importMetaResolve");
    if (tag === "require-resolve" || tag === "create-resolve") addAccess(node, "requireResolve");
  };

  function recordDeclaration(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      addReference(node, node.moduleSpecifier, ts.isImportDeclaration(node) ? "import" : "export");
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addReference(node, node.moduleReference.expression, "import-equals");
    } else if (ts.isImportTypeNode(node)) {
      const arg = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument;
      addReference(node, arg, "import-type");
    }
  }

  function typesOnly(node) {
    recordDeclaration(node);
    ts.forEachChild(node, typesOnly);
  }

  function visitFunction(node, parent) {
    const scope = { parent, names: new Map() };
    if (ts.isFunctionExpression(node) && node.name) scope.names.set(node.name.text, null);
    for (const parameter of node.parameters) bindPattern(scope, parameter.name, null);
    for (const parameter of node.parameters) {
      if (!ts.isIdentifier(parameter.name)) visit(parameter.name, scope, scope);
      if (parameter.type) typesOnly(parameter.type);
      if (parameter.initializer) visit(parameter.initializer, scope, scope);
    }
    if (node.type) typesOnly(node.type);
    for (const typeParameter of node.typeParameters ?? []) typesOnly(typeParameter);
    const bodyScope = { parent: scope, names: new Map() };
    hoistVars(node.body, bodyScope);
    visit(node.body, bodyScope, bodyScope);
  }

  function visit(node, scope, functionScope) {
    if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)
      && node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent)) {
      // Class bases are executable expressions, despite this shared TS type node.
      visit(node.expression, scope, functionScope);
      for (const arg of node.typeArguments ?? []) typesOnly(arg);
      return;
    }
    if (ts.isTypeNode(node) || declareOnly(node)) return typesOnly(node);
    if (ts.isFunctionLike(node)) {
      if (!node.body) return typesOnly(node);
      if (node.name && ts.isComputedPropertyName(node.name)) visit(node.name, scope, functionScope);
      for (const decorator of ts.getDecorators(node) ?? []) visit(decorator, scope, functionScope);
      for (const parameter of node.parameters) {
        for (const decorator of ts.getDecorators(parameter) ?? []) visit(decorator, scope, functionScope);
      }
      deferred.push(() => visitFunction(node, scope));
      return;
    }
    if (ts.isBlock(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node)) {
      scope = { parent: scope, names: new Map() };
      if (ts.isCaseBlock(node)) for (const clause of node.clauses) prebindStatements(clause.statements, scope);
      else prebindStatements(node.statements, scope);
      if (ts.isModuleBlock(node) || ts.isClassStaticBlockDeclaration(node.parent)) {
        functionScope = scope;
        ts.forEachChild(node, (child) => hoistVars(child, scope));
      }
    } else if (ts.isCatchClause(node)) {
      scope = { parent: scope, names: new Map() };
      if (node.variableDeclaration) bindPattern(scope, node.variableDeclaration.name, null);
    } else if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node))
      && node.initializer && ts.isVariableDeclarationList(node.initializer) && isBlockScoped(node.initializer)) {
      scope = { parent: scope, names: new Map() };
      for (const declaration of node.initializer.declarations) bindPattern(scope, declaration.name, null);
    } else if (ts.isClassExpression(node) && node.name) {
      scope = { parent: scope, names: new Map([[node.name.text, null]]) };
    }

    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const tag = originOf(node.expression, scope);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) addReference(node, arg, "dynamic-import");
      else if (tag === "import-meta-resolve") addReference(node, arg, tag, true);
      else if (tag === "cjs-require" || tag === "require-resolve") addReference(node, arg, "require", tag === "require-resolve");
      else if (tag === "require" || tag === "create-resolve") addReference(node, arg, "create-require", tag === "create-resolve");
      else if (tag === "createRequire" || tag === "getBuiltinModule") addAccess(node, tag);
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !directCallee(node)) {
      resolverAccess(node, originOf(node, scope));
    } else recordDeclaration(node);

    ts.forEachChild(node, (child) => visit(child, scope, functionScope));
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isVariableDeclarationList(node.parent)) {
      bindPattern(isBlockScoped(node.parent) ? scope : functionScope, node.name, originOf(node.initializer, scope), resolverAccess);
    }
  }

  hoistVars(sf, fileScope);
  prebindStatements(sf.statements, fileScope);
  for (const statement of sf.statements) visit(statement, fileScope, fileScope);
  // A function body sees enclosing bindings established later in the source.
  for (const visitBody of deferred) visitBody();
  return { references, accesses };
}

export function scanSources(texts, sourceFiles, root, rootReal, { includeSdk = false } = {}) {
  const edges = [];
  const unresolved = [];
  const references = [];
  const loaderAccesses = [];
  const helpers = Object.fromEntries(HELPER_NAMES.map((name) => [name, []]));
  const parse = (file) => ts.createSourceFile(file, texts.get(file), ts.ScriptTarget.Latest, true, SCRIPT_KIND.get(path.posix.extname(file)));
  for (const file of sourceFiles) {
    const sf = parse(file);
    const scan = extractModuleReferences(sf);
    for (const ref of scan.references) {
      if (ref.isLocal) {
        resolveSpecifier(ref, texts, root, rootReal);
        if (ref.target === null) unresolved.push({ file, line: ref.line, specifier: ref.specifier });
        else if (ref.target !== file) edges.push({ from: file, to: ref.target, line: ref.line, specifier: ref.specifier });
      }
      references.push(ref);
    }
    for (const access of scan.accesses) loaderAccesses.push(access);
    collectHelpers(sf, helpers);
  }

  const sdkReferences = [];
  if (includeSdk) {
    const sourceSet = new Set(sourceFiles);
    for (const ref of references) sdkReferences.push(ref);
    for (const file of texts.keys()) {
      if (sourceSet.has(file)) continue;
      for (const ref of extractModuleReferences(parse(file)).references) sdkReferences.push(ref);
    }
    sdkReferences.sort(compareEdge);
  }
  edges.sort(compareEdge);
  references.sort(compareEdge);
  loaderAccesses.sort(compareEdge);
  unresolved.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.specifier.localeCompare(b.specifier));
  return { edges, unresolved, references, loaderAccesses, helpers, sdkReferences };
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

function isStore(file) {
  return file.startsWith("server/store/");
}

export function classifyEdges(texts, edges) {
  const domainToPaseo = [];
  const domainToDrivers = [];
  const driversToDomain = [];
  const domainToApiPresent = [];
  const serviceToRouteModule = [];
  const paseoToDomain = [];
  const storeToDomain = [];
  const storeToUpper = [];
  for (const edge of edges) {
    const targetText = texts.get(edge.to) ?? "";
    const route = isRouteModule(edge.to, targetText);
    const present = edge.to === "server/present.ts";
    if (isDomain(edge.from) && isPaseo(edge.to)) domainToPaseo.push(edge);
    if (isDomain(edge.from) && edge.to.startsWith("server/drivers/")) domainToDrivers.push(edge);
    if (edge.from.startsWith("server/drivers/") && isDomain(edge.to) && !isDomainPort(edge.to)) driversToDomain.push(edge);
    if (isDomain(edge.from) && (present || route)) domainToApiPresent.push(edge);
    // Adapters implement domain/ports. Any other paseo -> domain edge stays illegal.
    if (isPaseo(edge.from) && isDomain(edge.to) && !isDomainPort(edge.to)) paseoToDomain.push(edge);
    if (isServiceFile(edge.from, texts.get(edge.from) ?? "") && route) serviceToRouteModule.push(edge);
    if (isStore(edge.from)) {
      if (isDomain(edge.to)) storeToDomain.push(edge);
      else if (edge.to.startsWith("server/") && !isStore(edge.to) && !STORE_ALLOWED_LEAVES.has(edge.to)) storeToUpper.push(edge);
    }
  }
  return { domainToPaseo, domainToDrivers, driversToDomain, domainToApiPresent, serviceToRouteModule, paseoToDomain, storeToDomain, storeToUpper };
}

function publicEdge(edge) {
  return { from: edge.from, to: edge.to, line: edge.line, specifier: edge.specifier };
}

function collectHelpers(sf, helpers) {
  const add = (name, body) => {
    if (!body || !name || !ts.isIdentifier(name) || !Object.hasOwn(helpers, name.text)) return;
    helpers[name.text].push({
      file: sf.fileName,
      line: sf.getLineAndCharacterOfPosition(name.getStart(sf)).line + 1,
      bodySha256: createHash("sha256").update(body.getText(sf)).digest("hex"),
    });
  };
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement)) add(statement.name, statement.body);
    else if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
      const value = unwrapExpression(declaration.initializer);
      if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) add(declaration.name, value.body);
    }
  }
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
  const texts = loadMetricsTexts(root);
  const files = [...texts.keys()].sort();
  const sourceFiles = files.filter(isSource);
  const testCode = files.filter(isTestCode);
  const namedTests = files.filter(isNamedTest);
  const stripped = new Map([...texts].map(([file, text]) => [file, stripForIdentifiers(text)]));
  const { edges, unresolved, helpers } = scanSources(texts, sourceFiles, root, realpathSync(root));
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
      imports: "TypeScript AST: literal imports, re-exports, type references and supported load/resolve calls; relative paths and project aliases resolve without tsconfig",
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
      domainToDrivers: layers.domainToDrivers.map(publicEdge),
      driversToDomain: layers.driversToDomain.map(publicEdge),
      domainToApiPresent: layers.domainToApiPresent.map(publicEdge),
      serviceToRouteModule: layers.serviceToRouteModule.map(publicEdge),
      paseoToDomain: layers.paseoToDomain.map(publicEdge),
      storeToDomain: layers.storeToDomain.map(publicEdge),
      storeToUpper: layers.storeToUpper.map(publicEdge),
    },
    duplicateHelpers: helpers,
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
      "The AST scan does not evaluate computed specifiers or track loader bindings across assignments or files.",
      "Side-effect CSS imports such as client/src/main.tsx → ./styles.css stay unresolved and are not graph nodes.",
      "Zero-reference candidates are not typechecked. A name used only through a namespace object or a string is still counted as unreferenced. Do not delete from this list alone.",
      "process.env counts identifier occurrences, not lines. cli/folio.ts has two occurrences on one line, so its line count is one lower than its occurrence count. The file total is the published metric.",
      "Duplicate-helper counts include top-level functions and arrow bindings of the canonical helper names, not methods, nested helpers or nearby names such as textReason.",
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
