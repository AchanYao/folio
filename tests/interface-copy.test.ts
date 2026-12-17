import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps localized interface literals in the message dictionary", () => {
  const root = new URL("../client/src/", import.meta.url);
  const files = [
    "app.tsx", "components/worktree-base-field.tsx", "components/ui/field.tsx", "components/ui/feedback.tsx",
    "components/ui/dialog.tsx", "components/ui/select.tsx", "components/ui/badge.tsx", "components/ui/disclosure.tsx",
    "lib/language.tsx", "lib/theme.tsx", "lib/labels.ts", "lib/format.ts", "lib/api.ts", "lib/use-resource.ts",
    "views/login.tsx", "views/overview.tsx", "views/board.tsx", "views/detail.tsx", "views/agents.tsx",
    "views/model-switch.tsx",
    "views/schedules.tsx",
    "features/schedules/schedule-model.ts",
    "features/schedules/use-schedules-workspace.ts",
    "features/schedules/schedule-detail.tsx",
    "features/schedules/schedule-form.tsx",
    "features/schedules/schedule-dialogs.tsx",
    "views/events.tsx",
    "views/settings.tsx",
    "views/template-batch-migration.tsx",
    "views/templates.tsx",
    ...readdirSync(new URL("views/templates/", root))
      .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
      .sort()
      .map((name) => `views/templates/${name}`),
    "views/template-share-dialogs.tsx",
    "views/template-import-diff.tsx",
    "views/template-audit-panel.tsx",
    "views/share-page.tsx",
    "features/shell/session-gate.tsx",
    "features/shell/use-page-route.ts",
    "features/shell/app-shell.tsx",
    "features/shell/global-search.tsx",
    "features/overview/use-inbox-workspace.ts",
    "features/overview/overview-workspace.tsx",
    "features/board/use-board-tasks.ts",
    "features/board/free-sessions.ts",
    "views/board-free-session.tsx",
    "features/create/create-dialog.tsx",
    "views/detail/detail-view.ts",
    "views/detail/use-task-detail.ts",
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
