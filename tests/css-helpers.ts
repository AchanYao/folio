import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const importPattern = /@import\s+(?:"([^"]+)"|'([^']+)')\s*;/g;

/** Inline relative `@import`s from the client stylesheet entry. Skips Tailwind. */
export function loadClientStylesCss(entry = path.join(process.cwd(), "client/src/styles.css")): string {
  return inlineCssImports(path.resolve(entry), []);
}

function inlineCssImports(file: string, stack: readonly string[]): string {
  const resolved = path.resolve(file);
  if (stack.includes(resolved)) {
    throw new Error(`CSS import cycle: ${[...stack, resolved].join(" -> ")}`);
  }
  if (!existsSync(resolved)) throw new Error(`CSS import not found: ${resolved}`);
  const text = readFileSync(resolved, "utf8");
  const next = [...stack, resolved];
  // A fresh regex per file: a shared /g lastIndex breaks while replace recurses.
  return text.replace(new RegExp(importPattern.source, "g"), (_full, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
    const spec = doubleQuoted ?? singleQuoted ?? "";
    if (spec === "tailwindcss" || spec.startsWith("tailwindcss/")) return "";
    if (!spec.startsWith(".")) throw new Error(`Unsupported CSS import "${spec}" in ${resolved}`);
    return inlineCssImports(path.resolve(path.dirname(resolved), spec), next);
  });
}
