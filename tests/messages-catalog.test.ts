import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  collectMessageCatalogs,
  type MessageCatalog,
  type MessageCatalogRegistry,
  type MessageEntry,
} from "../client/src/lib/message-entry.js";
import {
  MESSAGE_CATALOGS,
  MESSAGE_CATALOGS_BY_DOMAIN,
  translate,
  type MessageKey,
} from "../client/src/lib/messages.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_SRC_DIR = path.join(REPO_ROOT, "client", "src");
const FEATURES_DIR = path.join(CLIENT_SRC_DIR, "features");
const CONTRACT_DIR = path.join(REPO_ROOT, "tests", "contracts", "messages");
const DOMAIN_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODULE_SPECIFIER = "@/lib/message-entry";

const numericSuffixAllow: Record<string, true> = {
  modelSwitchSample402: true,
  modelSwitchSample429: true,
};

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\d+)\}/g)].map((match) => match[1]).sort(byCodePoint);
}

function normalizeEntry(key: string, entry: MessageEntry, problems: string[]): readonly [string, string, string?, number?] {
  const [zhCN, en, third, fourth] = entry;
  if (zhCN === "" || en === "") problems.push(`${key} empty`);
  let enSingular: string | undefined;
  let countIndex: number | undefined;
  if (fourth !== undefined) {
    if (typeof third !== "string" || third === "") problems.push(`${key} singular`);
    if (typeof fourth !== "number" || !Number.isInteger(fourth) || fourth < 0) problems.push(`${key} count`);
    enSingular = typeof third === "string" ? third : undefined;
    countIndex = fourth;
  } else if (third !== undefined) {
    if (typeof third !== "string" || third === "") problems.push(`${key} singular`);
    enSingular = typeof third === "string" ? third : undefined;
  }
  const zhPlaceholders = placeholders(zhCN);
  if (placeholders(en).join() !== zhPlaceholders.join()) problems.push(`${key} en placeholders`);
  if (enSingular !== undefined && placeholders(enSingular).join() !== zhPlaceholders.join()) {
    problems.push(`${key} singular placeholders`);
  }
  if (/\d$/.test(key) && !numericSuffixAllow[key]) problems.push(`${key} numeric suffix`);
  return countIndex === undefined
    ? (enSingular === undefined ? [zhCN, en] as const : [zhCN, en, enSingular] as const)
    : [zhCN, en, enSingular ?? "", countIndex] as const;
}

function formatCatalogSnapshot(catalog: MessageCatalog, problems: string[]): string {
  const snapshot: Record<string, readonly [string, string, string?, number?]> = Object.create(null);
  const sortedKeys = Object.keys(catalog).sort(byCodePoint);
  for (const key of sortedKeys) {
    snapshot[key] = normalizeEntry(key, catalog[key], problems);
  }
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

function collectFiles(dir: string, predicate: (rel: string) => boolean, prefix = "", out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, predicate, rel, out);
    } else if (entry.isFile() && predicate(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function listFeatureDomains(featuresDir: string): string[] {
  const domains: string[] = [];
  for (const entry of readdirSync(featuresDir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name))) {
    if (!entry.isDirectory()) continue;
    const messagesPath = path.join(featuresDir, entry.name, "messages.ts");
    try {
      const files = readdirSync(path.join(featuresDir, entry.name));
      if (files.includes("messages.ts")) {
        if (!DOMAIN_SLUG_RE.test(entry.name)) {
          throw new Error(`Invalid feature domain slug "${entry.name}" for ${messagesPath}`);
        }
        domains.push(entry.name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return domains.sort(byCodePoint);
}

function hasExportModifier(node: ts.HasModifiers): boolean {
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function validateDomainCatalogSource(domain: string, fileName: string, sourceText: string): {
  declaredDomain: string | null;
  errors: string[];
} {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const errors: string[] = [];
  const catalogVars: Array<{ name: string; isMessageCatalog: boolean }> = [];
  const defaultExports: ts.Expression[] = [];
  const moduleAugmentations: ts.ModuleDeclaration[] = [];

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      errors.push(`${fileName}: unexpected named/re-export declaration`);
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      if (stmt.isExportEquals) {
        errors.push(`${fileName}: export= assignment is forbidden`);
      } else {
        defaultExports.push(stmt.expression);
      }
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      if (hasExportModifier(stmt)) {
        errors.push(`${fileName}: named value export is forbidden`);
      }
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const isMessageCatalog = isConst
            && ts.isCallExpression(decl.initializer)
            && ts.isIdentifier(decl.initializer.expression)
            && decl.initializer.expression.text === "messageCatalog"
            && decl.initializer.arguments.length === 1
            && ts.isObjectLiteralExpression(decl.initializer.arguments[0]);
          catalogVars.push({ name: decl.name.text, isMessageCatalog });
        }
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (hasExportModifier(stmt)) {
        errors.push(`${fileName}: named value export is forbidden`);
      }
      continue;
    }
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      if (hasExportModifier(stmt)) {
        errors.push(`${fileName}: named type export is forbidden`);
      }
      continue;
    }
    if (ts.isModuleDeclaration(stmt)) {
      moduleAugmentations.push(stmt);
      continue;
    }
  }

  const validCatalogVars = catalogVars.filter((v) => v.isMessageCatalog);
  if (validCatalogVars.length !== 1) {
    errors.push(`${fileName}: expected exactly 1 const <id> = messageCatalog({...}) declaration, found ${validCatalogVars.length}`);
  }
  const catalogId = validCatalogVars.length === 1 ? validCatalogVars[0].name : null;

  if (defaultExports.length !== 1) {
    errors.push(`${fileName}: expected exactly 1 export default <id>, found ${defaultExports.length}`);
  } else if (catalogId !== null && (!ts.isIdentifier(defaultExports[0]) || defaultExports[0].text !== catalogId)) {
    errors.push(`${fileName}: export default must reference "${catalogId}"`);
  }

  let declaredDomain: string | null = null;
  if (moduleAugmentations.length !== 1) {
    errors.push(`${fileName}: expected exactly 1 declare module "${MODULE_SPECIFIER}", found ${moduleAugmentations.length}`);
  } else {
    const mod = moduleAugmentations[0];
    const hasDeclare = Boolean(ts.getModifiers(mod)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword));
    if (!hasDeclare || !ts.isStringLiteral(mod.name) || mod.name.text !== MODULE_SPECIFIER) {
      errors.push(`${fileName}: module declaration must be declare module "${MODULE_SPECIFIER}"`);
    } else if (!mod.body || !ts.isModuleBlock(mod.body) || mod.body.statements.length !== 1) {
      errors.push(`${fileName}: declare module block must contain exactly 1 interface declaration`);
    } else {
      const inner = mod.body.statements[0];
      if (!ts.isInterfaceDeclaration(inner) || inner.name.text !== "MessageCatalogRegistry") {
        errors.push(`${fileName}: declare module must declare interface MessageCatalogRegistry`);
      } else if (inner.heritageClauses?.length || inner.typeParameters?.length || inner.members.length !== 1) {
        errors.push(`${fileName}: MessageCatalogRegistry augmentation must have exactly 1 property member`);
      } else {
        const member = inner.members[0];
        if (!ts.isPropertySignature(member) || member.questionToken || !member.name || !ts.isStringLiteral(member.name)) {
          errors.push(`${fileName}: MessageCatalogRegistry member must use a quoted string literal domain key`);
        } else {
          declaredDomain = member.name.text;
          if (declaredDomain !== domain) {
            errors.push(`${fileName}: declared domain "${declaredDomain}" does not match directory "${domain}"`);
          }
          const typeNode = member.type;
          if (
            !typeNode
            || !ts.isTypeQueryNode(typeNode)
            || !ts.isIdentifier(typeNode.exprName)
            || (catalogId !== null && typeNode.exprName.text !== catalogId)
          ) {
            errors.push(`${fileName}: MessageCatalogRegistry["${declaredDomain}"] must have type "typeof ${catalogId ?? "<id>"}"`);
          }
        }
      }
    }
  }

  return { declaredDomain, errors };
}

function validateContractDirectory(contractDir: string, expectedDomains: readonly string[]): string[] {
  const errors: string[] = [];
  const entries = readdirSync(contractDir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
  const unexpected = entries
    .filter((entry) => !entry.isFile() || !entry.name.endsWith(".json"))
    .map((entry) => entry.name);
  if (unexpected.length > 0) {
    errors.push(`unexpected non-json entries or subdirectories: ${unexpected.join(", ")}`);
  }
  const actualDomains = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.slice(0, -5))
    .sort(byCodePoint);
  const expectedSorted = [...expectedDomains].sort(byCodePoint);
  const missing = expectedSorted.filter((d) => !actualDomains.includes(d));
  const orphans = actualDomains.filter((d) => !expectedSorted.includes(d));
  if (missing.length > 0) errors.push(`missing contract snapshots: ${missing.join(", ")}`);
  if (orphans.length > 0) errors.push(`orphan contract snapshots: ${orphans.join(", ")}`);
  return errors;
}

function findMessageEntryAugmentations(sourceFilePath: string, sourceText: string): boolean {
  const sf = ts.createSourceFile(sourceFilePath, sourceText, ts.ScriptTarget.Latest, true, sourceFilePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let found = false;
  function visit(node: ts.Node) {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name) && node.name.text.includes("message-entry")) {
      found = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function findStaticFeatureMessageImports(sourceText: string): string[] {
  const sf = ts.createSourceFile("client/src/lib/messages.ts", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const staticRe = /features\/.*\/messages(?:\.ts)?$/;
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && staticRe.test(node.moduleSpecifier.text)) {
      hits.push(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && staticRe.test(node.moduleSpecifier.text)) {
      hits.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0])
      && staticRe.test(node.arguments[0].text)
    ) {
      hits.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// Compile-time closure and non-emptiness assertions for MessageKey and MessageCatalogRegistry.
type MessageKeyIsClosed = string extends MessageKey ? true : false;
const messageKeyIsClosed: MessageKeyIsClosed = false;
type MessageKeyIsNonEmpty = [MessageKey] extends [never] ? true : false;
const messageKeyIsNonEmpty: MessageKeyIsNonEmpty = false;
type RegistryKeysAreNonEmpty = [keyof MessageCatalogRegistry] extends [never] ? true : false;
const registryKeysAreNonEmpty: RegistryKeysAreNonEmpty = false;
const validShellKey: MessageKey = "appearance";
const validHyphenatedDomainKey: MessageKey = "deckModeTide";
// @ts-expect-error Invalid message key must fail compile-time check when MessageKey stays closed.
const invalidMessageKey: MessageKey = "__definitely_not_a_real_message_key__";
void messageKeyIsClosed;
void messageKeyIsNonEmpty;
void registryKeysAreNonEmpty;
void validShellKey;
void validHyphenatedDomainKey;
void invalidMessageKey;

describe("frontend message catalogs", () => {
  it("keeps four-way alignment across disk domains, runtime glob, declare module AST, and per-domain snapshots", async () => {
    const diskDomains = listFeatureDomains(FEATURES_DIR);
    expect(diskDomains.length).toBeGreaterThan(0);

    const runtimeDomains = Object.keys(MESSAGE_CATALOGS_BY_DOMAIN).sort(byCodePoint);
    expect(runtimeDomains).toEqual(diskDomains);
    expect(MESSAGE_CATALOGS).toEqual(runtimeDomains.map((domain) => MESSAGE_CATALOGS_BY_DOMAIN[domain]));

    const astErrors: string[] = [];
    const declaredDomains: string[] = [];
    for (const domain of diskDomains) {
      const filePath = path.join(FEATURES_DIR, domain, "messages.ts");
      const sourceText = readFileSync(filePath, "utf8");
      const result = validateDomainCatalogSource(domain, `client/src/features/${domain}/messages.ts`, sourceText);
      astErrors.push(...result.errors);
      if (result.declaredDomain !== null) declaredDomains.push(result.declaredDomain);
    }
    expect(astErrors).toEqual([]);
    expect(declaredDomains.sort(byCodePoint)).toEqual(diskDomains);

    const allMessageFiles = collectFiles(CLIENT_SRC_DIR, (rel) => path.posix.basename(rel) === "messages.ts");
    const allowedMessageFiles = ["lib/messages.ts", ...diskDomains.map((domain) => `features/${domain}/messages.ts`)].sort(byCodePoint);
    expect(allMessageFiles.sort(byCodePoint)).toEqual(allowedMessageFiles);

    const allTsFiles = collectFiles(CLIENT_SRC_DIR, (rel) => rel.endsWith(".ts") || rel.endsWith(".tsx"));
    const strayAugmentations: string[] = [];
    const allowedDomainFiles = new Set(diskDomains.map((domain) => `features/${domain}/messages.ts`));
    for (const rel of allTsFiles) {
      if (allowedDomainFiles.has(rel)) continue;
      if (findMessageEntryAugmentations(rel, readFileSync(path.join(CLIENT_SRC_DIR, rel), "utf8"))) {
        strayAugmentations.push(rel);
      }
    }
    expect(strayAugmentations).toEqual([]);

    const aggregatorText = readFileSync(path.join(CLIENT_SRC_DIR, "lib", "messages.ts"), "utf8");
    expect(aggregatorText).toContain("import.meta.glob");
    expect(findStaticFeatureMessageImports(aggregatorText)).toEqual([]);

    const seen = new Map<string, readonly [string, string, string?, number?]>();
    const duplicates: string[] = [];
    const problems: string[] = [];

    // Match per-domain snapshots BEFORE checking directory bijection so vitest --update
    // writes newly added domain files before asserting strict 1:1 parity.
    for (const domain of diskDomains) {
      const catalog = MESSAGE_CATALOGS_BY_DOMAIN[domain];
      expect(catalog, `missing runtime catalog for ${domain}`).toBeDefined();
      const snapshotJson = formatCatalogSnapshot(catalog, problems);
      await expect(snapshotJson).toMatchFileSnapshot(path.join(CONTRACT_DIR, `${domain}.json`));

      for (const [key, entry] of Object.entries(catalog)) {
        if (seen.has(key)) duplicates.push(key);
        seen.set(key, normalizeEntry(key, entry, []));
      }
    }

    expect(duplicates).toEqual([]);
    expect(problems).toEqual([]);
    expect(validateContractDirectory(CONTRACT_DIR, diskDomains)).toEqual([]);

    for (const [key, entry] of seen) {
      expect(translate("zh-CN", key as MessageKey)).toBe(entry[0]);
      expect(translate("en", key as MessageKey)).toBe(entry[1]);
    }
    expect(seen.size).toBeGreaterThan(0);
  });

  it("rejects invalid inputs in collectMessageCatalogs", () => {
    expect(() => collectMessageCatalogs({})).toThrow(/no feature message catalogs/i);
    expect(() => collectMessageCatalogs({ "../features/nested/dir/messages.ts": { a: ["中", "en"] } })).toThrow(/invalid/i);
    expect(() => collectMessageCatalogs({ "../features/Upper/messages.ts": { a: ["中", "en"] } })).toThrow(/invalid/i);
    expect(() => collectMessageCatalogs({ "../features/foo_bar/messages.ts": { a: ["中", "en"] } })).toThrow(/invalid/i);
    expect(() => collectMessageCatalogs({ "../features/alpha/messages.ts": undefined })).toThrow(/plain object/i);
    expect(() => collectMessageCatalogs({ "../features/alpha/messages.ts": null })).toThrow(/plain object/i);
    expect(() => collectMessageCatalogs({ "../features/alpha/messages.ts": [] })).toThrow(/plain object/i);
    expect(() => collectMessageCatalogs({ "../features/alpha/messages.ts": "nope" })).toThrow(/plain object/i);
    expect(() => collectMessageCatalogs({
      "../features/alpha/messages.ts": { sharedA: ["甲", "A"], sharedB: ["乙", "B"] },
      "../features/beta/messages.ts": { sharedA: ["丙", "C"], sharedB: ["丁", "D"] },
    })).toThrow(/sharedA.*alpha.*beta.*sharedB.*alpha.*beta/s);
  });

  it("rejects malformed domain catalog ASTs", () => {
    const valid = [
      'import { messageCatalog } from "@/lib/message-entry";',
      "const catalog = messageCatalog({ hello: [\"你好\", \"Hello\"] });",
      'declare module "@/lib/message-entry" {',
      "  interface MessageCatalogRegistry {",
      '    "alpha": typeof catalog;',
      "  }",
      "}",
      "export default catalog;",
    ].join("\n");
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", valid).errors).toEqual([]);

    expect(validateDomainCatalogSource(
      "alpha",
      "alpha/messages.ts",
      'import { messageCatalog } from "@/lib/message-entry";\nconst catalog = messageCatalog({ a: ["中", "en"] });\nexport default catalog;',
    ).errors.length).toBeGreaterThan(0);

    expect(validateDomainCatalogSource("beta", "beta/messages.ts", valid).errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/does not match directory/)]),
    );

    const multiDomain = valid.replace(
      '"alpha": typeof catalog;',
      '"alpha": typeof catalog;\n    "beta": typeof catalog;',
    );
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", multiDomain).errors.length).toBeGreaterThan(0);

    const noWrapper = valid.replace("messageCatalog({", "({").replace("});", "}) as const;");
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", noWrapper).errors.length).toBeGreaterThan(0);

    const noDefault = valid.replace("export default catalog;", "");
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", noDefault).errors.length).toBeGreaterThan(0);

    const namedExport = `${valid}\nexport const extra = 1;`;
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", namedExport).errors.length).toBeGreaterThan(0);

    const wrongTypeof = valid.replace("typeof catalog", "typeof other");
    expect(validateDomainCatalogSource("alpha", "alpha/messages.ts", wrongTypeof).errors.length).toBeGreaterThan(0);
  });

  it("rejects missing snapshots, orphan snapshots, non-json files, and subdirectories", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "folio-msg-contracts-"));
    try {
      writeFileSync(path.join(dir, "alpha.json"), "{}\n");
      writeFileSync(path.join(dir, "orphan.json"), "{}\n");
      writeFileSync(path.join(dir, "stray.txt"), "hi\n");
      mkdirSync(path.join(dir, "nested"));

      const errors = validateContractDirectory(dir, ["alpha", "missing"]);
      expect(errors).toEqual(expect.arrayContaining([
        expect.stringMatching(/unexpected non-json entries.*nested.*stray\.txt|stray\.txt.*nested/),
        expect.stringMatching(/missing contract snapshots: missing/),
        expect.stringMatching(/orphan contract snapshots: orphan/),
      ]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
