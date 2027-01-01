import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function collectSourceFiles(dir: URL, prefix = "", out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectSourceFiles(new URL(`${entry.name}/`, dir), rel, out);
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(rel);
    }
  }
  return out;
}

function isDictionaryFile(file: string): boolean {
  return file === "lib/messages.ts"
    || file === "lib/onboarding-copy.ts"
    || /^features\/[^/]+\/messages\.ts$/.test(file);
}

function isInsideHighSignalTerms(node: ts.Node): boolean {
  if (!ts.isStringLiteral(node) || !node.parent || !ts.isArrayLiteralExpression(node.parent)) return false;
  const decl = node.parent.parent;
  return Boolean(decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.name.text === "HIGH_SIGNAL_TERMS");
}

function isAllowedNonUiLiteral(file: string, node: ts.Node, text: string): boolean {
  // Language self-name stays in Chinese regardless of current UI language.
  if (file === "lib/language.tsx" && text === "简体中文") return true;
  // Comment outline heading signal words used for matching user comments, never rendered as UI copy.
  if (file === "views/detail/comment-outline.ts" && isInsideHighSignalTerms(node)) return true;
  // Legacy backend error matching regexes live in views/detail/status.ts.
  if (file === "views/detail/status.ts" && ts.isRegularExpressionLiteral(node)) return true;
  return false;
}

it("keeps localized interface literals in the message dictionary across all client/src files", () => {
  const root = new URL("../client/src/", import.meta.url);
  const files = collectSourceFiles(root).filter((file) => !isDictionaryFile(file));
  // Sanity check that recursive scan actually covers the full client tree.
  expect(files.length).toBeGreaterThan(100);
  const unexpected: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
        if (CJK.test(node.text) && !isAllowedNonUiLiteral(file, node, node.text)) {
          unexpected.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.text.trim()}`);
        }
      } else if (ts.isRegularExpressionLiteral(node)) {
        if (CJK.test(node.text) && !isAllowedNonUiLiteral(file, node, node.text)) {
          unexpected.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.text.trim()}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(unexpected).toEqual([]);
});
