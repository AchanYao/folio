import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { ERROR_CATALOG, fieldLabelEn } from "../shared/errors.js";

/**
 * Guards the migration: no module under `server/` hand-writes user-facing Chinese
 * error copy. Every error message comes from `shared/errors.ts` by catalog key, so
 * a wording edit cannot silently drop the English translation.
 */

/** Server files allowed to spell error copy directly. */
const EXEMPT_FILES: Record<string, true> = {
  "server/errors.ts": true, // the `httpError` factory itself
};

/** Argument positions that carry display copy, per callee. Absent means "must not be Chinese copy". */
const KEY_ARGUMENT: Record<string, number> = {
  httpError: 2,
  readBoundedBody: 2,
  readJsonObject: 2,
};

const CJK = /[\u3400-\u9fff]/;
const CATALOG_KEYS = new Set(Object.keys(ERROR_CATALOG));

function serverFiles(dir: URL, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    if (entry.isDirectory()) serverFiles(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full.pathname);
  }
  return out;
}

function chineseLiteral(node: ts.Node | undefined): string | null {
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

function literalText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

const VALIDATION_LABEL_CALLEES = new Set([
  "text",
  "required",
  "requiredText",
  "optionalText",
  "optionalStrictText",
  "optionalRequiredText",
  "optionalId",
  "flag",
  "boolFlag",
  "flagOf",
  "idOf",
  "boundedText",
  "ruleStringList",
  "shareObject",
  "shareFields",
  "shareText",
  "canonicalWaitUntil",
  "requireExactSource",
  "patchText",
  "requiredId",
  "keyList",
  "keyOf",
  "objectOf",
]);

function sampleTemplateText(node: ts.Node, bindings: Map<string, string>): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) return bindings.get(node.text) ?? null;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const resolved = sampleTemplateText(span.expression, bindings);
      // Replace dynamic index expressions (e.g. `${position + 1}`) with a sample integer so stage labels can be validated.
      out += resolved ?? "1";
      out += span.literal.text;
    }
    return out;
  }
  return null;
}

describe("server error copy", () => {
  it("only spells Chinese copy through the shared catalog", () => {
    const copyProblems: string[] = [];
    const keyProblems: string[] = [];
    for (const file of serverFiles(new URL("../server/", import.meta.url))) {
      const name = file.split("/server/")[1] ?? file;
      if (EXEMPT_FILES[`server/${name}`] === true) continue;
      const source = ts.createSourceFile(name, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        const call = ts.isNewExpression(node) || ts.isCallExpression(node) ? node : null;
        const callee = call ? calleeName(call.expression) : null;
        if (call && callee && (callee === "HttpError" || callee === "httpError" || callee === "ExternalHttpError" || callee in KEY_ARGUMENT)) {
          const { line } = source.getLineAndCharacterOfPosition(call.getStart());
          const at = `server/${name}:${line + 1} ${callee}`;
          for (let position = 2; position <= 3; position += 1) {
            const literal = chineseLiteral(call.arguments?.[position]);
            if (literal) copyProblems.push(`${at}: ${literal}`);
          }
          const keyPosition = KEY_ARGUMENT[callee];
          const key = keyPosition === undefined ? null : literalText(call.arguments?.[keyPosition]);
          if (key !== null && !CATALOG_KEYS.has(key)) keyProblems.push(`${at}: ${key}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(copyProblems).toEqual([]);
    expect(keyProblems).toEqual([]);
  });

  it("keeps the documented pass-through errors untouched", () => {
    const connections = readFileSync(new URL("../server/api/human/connections.ts", import.meta.url), "utf8");
    expect(connections).toContain("explainedToHttpError(502, explained)");
    expect(connections).toContain('httpError(400, "bad_url", target.errorKey, target.errorParams)');
  });

  it("has no legacy Chinese-keyed translation table left", () => {
    const i18n = readFileSync(new URL("../server/i18n.ts", import.meta.url), "utf8");
    for (const legacy of ["ERROR_MESSAGE_EN", "ERROR_HINT_EN", "englishErrorMessage", "templatedMessage", "templatedHint"]) {
      expect(i18n).not.toContain(legacy);
    }
  });

  it("keeps the MCP endpoint free of hand-written Chinese copy", () => {
    const mcp = readFileSync(new URL("../server/api/agent/mcp.ts", import.meta.url), "utf8");
    expect(CJK.test(mcp)).toBe(false);
  });

  it("maps every Chinese validation label in server/ to English without CJK", () => {
    const unmapped: string[] = [];
    for (const file of serverFiles(new URL("../server/", import.meta.url))) {
      const name = file.split("/server/")[1] ?? file;
      const source = ts.createSourceFile(name, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, outerBindings: Map<string, string>): void => {
        let bindings = outerBindings;
        if (ts.isBlock(node) || ts.isSourceFile(node)) {
          bindings = new Map(outerBindings);
          for (const stmt of node.statements) {
            if (ts.isVariableStatement(stmt)) {
              for (const decl of stmt.declarationList.declarations) {
                if (ts.isIdentifier(decl.name) && decl.initializer) {
                  const sample = sampleTemplateText(decl.initializer, bindings);
                  if (sample !== null && CJK.test(sample)) bindings.set(decl.name.text, sample);
                }
              }
            }
          }
        }
        if (ts.isCallExpression(node)) {
          const callee = calleeName(node.expression);
          if (callee && VALIDATION_LABEL_CALLEES.has(callee)) {
            const labelArg = node.arguments[1];
            const sample = labelArg ? sampleTemplateText(labelArg, bindings) : null;
            if (sample !== null && CJK.test(sample)) {
              const english = fieldLabelEn(sample);
              if (CJK.test(english)) {
                const { line } = source.getLineAndCharacterOfPosition(node.getStart());
                unmapped.push(`server/${name}:${line + 1} ${callee}(..., ${JSON.stringify(sample)}) -> ${JSON.stringify(english)}`);
              }
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, bindings));
      };
      visit(source, new Map());
    }
    expect(unmapped).toEqual([]);
  });
});