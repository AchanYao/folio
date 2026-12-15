import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";

/**
 * Guards the migration: the API and HTTP layers own no user-facing Chinese
 * error copy any more. Every message comes from `shared/errors.ts`, so a
 * wording edit cannot silently drop the English translation.
 */
const MIGRATED = [
  "server/app.ts",
  "server/http-body.ts",
  "server/http/validate.ts",
  "server/api/agent/admin.ts",
  "server/api/agent/mcp-handlers.ts",
  "server/api/agent/mcp-schemas.ts",
  "server/api/agent/mcp.ts",
  "server/api/agent/ops.ts",
  "server/api/agent/rest.ts",
  "server/api/human/attachments.ts",
  "server/api/human/auth.ts",
  "server/api/human/comments.ts",
  "server/api/human/connections.ts",
  "server/api/human/context.ts",
  "server/api/human/events.ts",
  "server/api/human/links.ts",
  "server/api/human/projects.ts",
  "server/api/human/schedules.ts",
  "server/api/human/settings.ts",
  "server/api/human/shares.ts",
  "server/api/human/tasks.ts",
  "server/api/human/template-share-preview.ts",
  "server/api/human/templates.ts",
  "server/api/human/tokens.ts",
  "server/api/human/workflow.ts",
  "server/api/shared/events.ts",
  "server/api/shared/model-switch.ts",
] as const;

/** Argument positions that carry display copy, per callee. */
const COPY_ARGUMENTS: Record<string, number[]> = {
  HttpError: [2, 3],
  httpError: [2],
  readBoundedBody: [2],
  readJsonObject: [2],
};

const CJK = /[\u3400-\u9fff]/;

function chineseCopy(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return CJK.test(node.text) ? node.text : null;
  }
  if (ts.isTemplateExpression(node)) {
    const text = node.getText();
    return CJK.test(text) ? text : null;
  }
  return null;
}

function calleeName(node: ts.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return null;
}

describe("migrated error call sites", () => {
  it("never hand-writes Chinese copy outside the shared catalog", () => {
    const problems: string[] = [];
    for (const file of MIGRATED) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        const call = ts.isNewExpression(node) || ts.isCallExpression(node) ? node : null;
        if (call) {
          const name = calleeName(call.expression);
          const positions = name && Object.hasOwn(COPY_ARGUMENTS, name) ? COPY_ARGUMENTS[name] : undefined;
          for (const position of positions ?? []) {
            const literal = chineseCopy(call.arguments?.[position]);
            if (literal) {
              const { line } = source.getLineAndCharacterOfPosition(call.getStart());
              problems.push(`${file}:${line + 1} ${name}: ${literal}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(problems).toEqual([]);
  });

  it("keeps the documented pass-through errors untouched", () => {
    const connections = readFileSync(new URL("../server/api/human/connections.ts", import.meta.url), "utf8");
    expect(connections).toContain("new HttpError(400, \"bad_url\", target.message, target.hint)");
    expect(connections).toContain("new HttpError(502, explained.code, explained.message, explained.hint)");
  });
});