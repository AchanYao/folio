import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadClientStylesCss } from "./css-helpers.js";
import { readAppearancePalette } from "../client/appearance-html.js";

const root = process.cwd();
const areas = [
  "tokens.css",
  "base.css",
  "shell.css",
  "primitives.css",
  "board.css",
  "detail.css",
  "inbox.css",
  "detail-workflow.css",
  "forms.css",
  "dialogs.css",
  "hosts-schedules.css",
  "responsive.css",
  "workflow-console.css",
  "templates.css",
  "motion.css",
  "settings.css",
] as const;

it("keeps design tokens in one file and imports style areas in source order", () => {
  expect(existsSync(path.join(root, "docs/design-tokens.css"))).toBe(false);
  const tokens = readFileSync(path.join(root, "client/src/styles/tokens.css"), "utf8");
  expect(tokens).toMatch(/:root\s*\{/);
  expect(tokens).toContain(':root[data-theme="dark"]');
  expect(tokens).not.toContain("docs/design-tokens.css");
  const palettes = Object.values(readAppearancePalette(tokens)).flatMap((modes) => Object.values(modes));
  expect(new Set(palettes.map((palette) => palette["--canvas"])).size).toBe(10);

  const entry = readFileSync(path.join(root, "client/src/styles.css"), "utf8");
  const imports = [...entry.matchAll(/@import\s+"([^"]+)"\s*;/g)].map((match) => match[1]);
  expect(imports).toEqual(["tailwindcss", ...areas.map((name) => `./styles/${name}`)]);
  expect(entry.replace(/@import\s+"[^"]+"\s*;/g, "").trim()).toBe("");
  for (const spec of imports.slice(1)) {
    expect(existsSync(path.join(root, "client/src", spec)), spec).toBe(true);
  }

  expect(readFileSync(path.join(root, "docs/DESIGN.md"), "utf8")).toContain("client/src/styles/tokens.css");
  expect(readFileSync(path.join(root, "AGENTS.md"), "utf8")).toContain("client/src/styles/tokens.css");

  const loaded = loadClientStylesCss();
  expect(loaded).not.toMatch(/@import/);
  expect(loaded).toContain("--background:");
  expect(loaded).toContain("--emphasis-edge:");
  expect(loaded).toContain(".app-root");
  expect(loaded).toContain(".dialog-content");
  expect(loaded).toContain("@keyframes");
});

it("inlines relative css imports and rejects a missing file or a cycle", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-css-"));
  try {
    writeFileSync(path.join(dir, "part.css"), ".part { color: red; }\n");
    writeFileSync(path.join(dir, "entry.css"), '@import "tailwindcss";\n@import "./part.css";\n');
    const loaded = loadClientStylesCss(path.join(dir, "entry.css"));
    expect(loaded).toContain(".part { color: red; }");
    expect(loaded).not.toContain("@import");

    writeFileSync(path.join(dir, "missing.css"), '@import "./nope.css";\n');
    expect(() => loadClientStylesCss(path.join(dir, "missing.css"))).toThrow(/CSS import not found/);

    writeFileSync(path.join(dir, "a.css"), '@import "./b.css";\n');
    writeFileSync(path.join(dir, "b.css"), '@import "./a.css";\n');
    expect(() => loadClientStylesCss(path.join(dir, "a.css"))).toThrow(/CSS import cycle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
