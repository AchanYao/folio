import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps localized interface literals in the message dictionary", () => {
  const root = new URL("../client/src/", import.meta.url);
  const files = [
    "app.tsx", "components/worktree-base-field.tsx", "components/ui/field.tsx", "components/ui/feedback.tsx",
    "components/ui/dialog.tsx", "lib/language.tsx", "lib/theme.tsx", "lib/labels.ts", "lib/format.ts", "lib/api.ts", "lib/use-resource.ts",
    "views/login.tsx", "views/overview.tsx", "views/board.tsx", "views/detail.tsx", "views/agents.tsx",
    "views/model-switch.tsx",
    "views/settings.tsx",
    "views/template-batch-migration.tsx",
    "views/share-page.tsx",
    ...readdirSync(new URL("views/detail/", root)).filter((name) => name.endsWith(".tsx")).map((name) => `views/detail/${name}`),
  ];
  const unexpected: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
        if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(node.text)
          && !(file === "lib/language.tsx" && node.text === "简体中文")) {
          unexpected.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.text.trim()}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(unexpected).toEqual([]);
});
