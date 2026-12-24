import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import { cleanup, FakeSession } from "./helpers.js";

const root = path.resolve(import.meta.dirname, "..");
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function markdownFiles(): string[] {
  const docsDir = path.join(root, "docs");
  const docs = readdirSync(docsDir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => path.join("docs", name));
  return ["README.md", "README.zh-CN.md", "CONTRIBUTING.md", "SECURITY.md", ...docs];
}

function stripCodeFences(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, "");
}

function h2Headings(markdown: string): string[] {
  return [...stripCodeFences(markdown).matchAll(/^##\s+(.+)$/gm)].map((match) => match[1]!.trim());
}

function walkTsFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walkTsFiles(full));
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) result.push(full);
  }
  return result;
}

function collectLocalTargets(body: string): string[] {
  const targets: string[] = [];
  for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    targets.push(match[1]!.trim().replace(/^<|>$/g, ""));
  }
  for (const match of body.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    targets.push(match[1]!.trim());
  }
  for (const match of body.matchAll(/<source\b[^>]*\bsrcset=["']([^"']+)["']/gi)) {
    for (const candidate of match[1]!.split(",")) {
      const url = candidate.trim().split(/\s+/)[0];
      if (url) targets.push(url);
    }
  }
  return targets;
}

it("keeps all local relative markdown links and HTML image sources valid with zero broken paths", () => {
  const broken: string[] = [];
  for (const rel of markdownFiles()) {
    const abs = path.join(root, rel);
    const body = stripCodeFences(readFileSync(abs, "utf8"));
    for (const target of collectLocalTargets(body)) {
      if (!target || target.startsWith("#") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) continue;
      const [filePart] = target.split("#");
      const cleanPath = filePart!.split("?")[0]!;
      if (!cleanPath) continue;
      const resolved = path.resolve(path.dirname(abs), cleanPath);
      const fromRoot = path.relative(root, resolved);
      if (fromRoot.startsWith("..") || path.isAbsolute(fromRoot) || !existsSync(resolved)) {
        broken.push(`${rel} -> ${target}`);
      }
    }
  }
  expect(broken).toEqual([]);
});

it("keeps bilingual user docs section structure aligned, READMEs concise, and English docs free of CJK corner brackets", () => {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["README.md", "README.zh-CN.md"],
    ["docs/setup.md", "docs/setup.zh-CN.md"],
    ["docs/deployment.md", "docs/deployment.zh-CN.md"],
    ["docs/workflow-templates.md", "docs/workflow-templates.zh-CN.md"],
    ["docs/api-reference.md", "docs/api-reference.zh-CN.md"],
  ];

  for (const [enRel, zhRel] of pairs) {
    const enContent = readFileSync(path.join(root, enRel), "utf8");
    const zhContent = readFileSync(path.join(root, zhRel), "utf8");
    expect(h2Headings(enContent), `${enRel} and ${zhRel} H2 counts should match`).toHaveLength(h2Headings(zhContent).length);
    expect(enContent, `${enRel} should not contain CJK corner brackets`).not.toMatch(/[「」]/);
  }

  for (const rel of ["README.md", "README.zh-CN.md"]) {
    const lines = readFileSync(path.join(root, rel), "utf8").trimEnd().split(/\r?\n/).length;
    expect(lines, `${rel} should stay concise (<= 220 lines)`).toBeLessThanOrEqual(220);
  }
});

it("contains no hardcoded 0.1.0 version strings in docs or server/cli source", () => {
  const offenders: string[] = [];
  for (const rel of markdownFiles()) {
    const content = readFileSync(path.join(root, rel), "utf8");
    if (/\b0\.1\.0\b/.test(content)) offenders.push(rel);
  }
  for (const dir of ["server", "cli"]) {
    for (const file of walkTsFiles(path.join(root, dir))) {
      const content = readFileSync(file, "utf8");
      if (/["'`]0\.1\.0["'`]/.test(content)) {
        offenders.push(path.relative(root, file));
      }
    }
  }
  expect(offenders).toEqual([]);
});

it("keeps package.json metadata clean and synchronized with .release-please-manifest.json", () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const manifest = JSON.parse(readFileSync(path.join(root, ".release-please-manifest.json"), "utf8")) as Record<string, string>;
  expect(Object.hasOwn(pkg, "main")).toBe(false);
  expect(pkg.private).toBe(true);
  expect(pkg.license).toBe("MIT");
  expect(pkg.author).toBe("Folio contributors");
  expect((pkg.engines as Record<string, string>).node).toBe(">=22.14.0 <23 || >=24.0.0 <25 || >=26.0.0");
  expect(pkg.version).toBe(manifest["."]);
  expect(statSync(path.join(root, ".node-version")).isFile()).toBe(true);
  expect(readFileSync(path.join(root, ".node-version"), "utf8").trim()).toBe("24");
});

function normalizeRouteShape(routePath: string): string {
  return routePath
    .replace(/\{[^}]+\}/g, ":param")
    .replace(/:[^/]+/g, ":param");
}

function extractDocumentedRoutes(markdown: string): string[] {
  const routes: string[] = [];
  for (const match of stripCodeFences(markdown).matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)(?:\/(?:GET|POST|PUT|PATCH|DELETE))*)\s+(\/[^`\s]+)`/g)) {
    const methods = match[1]!.split("/");
    const rawPath = match[2]!;
    const fullPath = rawPath === "/health" || rawPath.startsWith("/api/")
      ? rawPath
      : `/api/agent/v1${rawPath}`;
    for (const method of methods) {
      routes.push(`${method} ${normalizeRouteShape(fullPath)}`);
    }
  }
  return routes;
}

it("documents only real mounted routes and covers every /api/agent/v1/* route in both API reference docs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-docs-routes-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dir },
    { opener: () => new FakeSession(), serveClient: false },
  );
  opened.push({ root: dir, close: () => desk.close() });

  const mounted = new Set(
    desk.app.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${normalizeRouteShape(route.path)}`),
  );
  const mountedAgent = [...mounted].filter((entry) => entry.includes(" /api/agent/v1/")).sort();

  for (const rel of ["docs/api-reference.md", "docs/api-reference.zh-CN.md"]) {
    const content = readFileSync(path.join(root, rel), "utf8");
    const documented = extractDocumentedRoutes(content);
    const nonExistent = documented.filter((entry) => !mounted.has(entry));
    expect(nonExistent, `${rel} contains non-existent routes`).toEqual([]);

    const documentedSet = new Set(documented);
    const missingAgent = mountedAgent.filter((entry) => !documentedSet.has(entry));
    expect(missingAgent, `${rel} is missing mounted agent routes`).toEqual([]);
  }
});
