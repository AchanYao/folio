import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { afterEach, describe, expect, it } from "vitest";

interface ArchitectureBaseline {
  version: number;
  baseCommit: string;
  maxFileLines: number;
  over800: Record<string, { maxLines: number; reason: string }>;
}

type BaselineDocument = ArchitectureBaseline & Record<string, unknown>;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/check-arch.mjs");
const helperNames = [
  "text",
  "requiredRunId",
  "parseStatus",
  "optionalId",
  "optionalText",
  "stringList",
  "optionalRequiredText",
  "optionalNextAction",
  "artifactHref",
];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("architecture final-state gate", () => {
  it("passes a clean tree and reports tighten/remove notes for legacy exceptions", () => {
    const clean = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    const cleanRun = run(clean.root, clean.baselinePath);
    expect(cleanRun.status).toBe(0);
    expect(cleanRun.stdout).toContain("architecture check passed");
    expect(cleanRun.stderr).toBe("");

    const smaller = fixture(
      {
        "server/tight.ts": lines(801),
        "server/shrunk.ts": lines(800),
      },
      baseline({
        over800: {
          "server/tight.ts": exception(900),
          "server/shrunk.ts": exception(900),
          "server/gone.ts": exception(900),
        },
      }),
    );
    const smallerRun = run(smaller.root, smaller.baselinePath);
    expect(smallerRun.status).toBe(0);
    expect(smallerRun.stdout).toContain("可收紧 over800: server/tight.ts 900 → 801");
    expect(smallerRun.stdout).toContain("可移除 over800: server/shrunk.ts 已降至 800 行");
    expect(smallerRun.stdout).toContain("可移除 over800: server/gone.ts 不存在于源码集");
    expect(smallerRun.stderr).toBe("");
  });

  it("blocks shared, client, and server layer violations and allows legal edges", () => {
    const legal = fixture(
      {
        "cli/main.ts": "import \"../server/app.js\";\n",
        "client/src/ui.tsx": "import \"../../shared/types\";\n",
        "server/app.ts": "import \"../shared/types.js\";\n",
        "shared/types.ts": "export {}\n",
      },
      baseline(),
    );
    expect(run(legal.root, legal.baselinePath).status).toBe(0);

    const samples: Array<{ files: Record<string, string>; reason: string; file: string }> = [
      {
        files: { "shared/types.ts": "import \"../server/app.js\";\n", "server/app.ts": "export {}\n" },
        reason: "shared 只能依赖 shared",
        file: "shared/types.ts:1",
      },
      {
        files: { "shared/types.ts": "import \"../client/src/ui.js\";\n", "client/src/ui.tsx": "export {}\n" },
        reason: "shared 只能依赖 shared",
        file: "shared/types.ts:1",
      },
      {
        files: { "client/src/ui.tsx": "import \"../../server/app\";\n", "server/app.ts": "export {}\n" },
        reason: "client 只能依赖 client 或 shared",
        file: "client/src/ui.tsx:1",
      },
      {
        files: { "client/src/ui.tsx": "import \"../../cli/main\";\n", "cli/main.ts": "export {}\n" },
        reason: "client 只能依赖 client 或 shared",
        file: "client/src/ui.tsx:1",
      },
      {
        files: { "server/app.ts": "import \"../client/src/ui.js\";\n", "client/src/ui.tsx": "export {}\n" },
        reason: "server 不能依赖 client 或 cli",
        file: "server/app.ts:1",
      },
      {
        files: { "server/app.ts": "import \"../cli/main.js\";\n", "cli/main.ts": "export {}\n" },
        reason: "server 不能依赖 client 或 cli",
        file: "server/app.ts:1",
      },
    ];
    for (const sample of samples) {
      const sampleFixture = fixture(sample.files, baseline());
      const result = run(sampleFixture.root, sampleFixture.baselinePath);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(sample.file);
      expect(result.stderr).toContain(sample.reason);
      expect(result.stderr).toContain("不得通过调高基线绕过");
    }
  });

  it.each([
    ["multiline import", 'import {\n  App,\n} from "../server/app.js";', 3],
    ["type import", 'import type { AppOptions } from "../server/app.js";', 1],
    ["named re-export", 'export { App } from "../server/app.js";', 1],
    ["type re-export", 'export type { AppOptions } from "../server/app.js";', 1],
    ["star re-export", 'export * from "../server/app.js";', 1],
    ["dynamic import", 'void import("../server/app.js");', 1],
    ["require", 'require("../server/app.js");', 1],
  ])("blocks a shared-to-server edge through %s", (_kind, source, line) => {
    const tree = fixture({
      "shared/types.ts": `${source}\n`,
      "server/app.ts": "export const App = 1;\nexport type AppOptions = { id: string };\n",
    }, baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `layer: shared/types.ts:${line} 引用 ../server/app.js（server/app.ts），shared 只能依赖 shared`,
    );
  });

  it("blocks a server-to-client edge through the @/ alias", () => {
    const tree = fixture({
      "server/app.ts": 'import "@/ui.js";\n',
      "client/src/ui.tsx": "export {};\n",
    }, baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "layer: server/app.ts:1 引用 @/ui.js（client/src/ui.tsx），server 不能依赖 client 或 cli",
    );
  });

  it("reports linked code files and their blocked imports as integrity violations", () => {
    const tree = fixture({
      "shared/types.ts": 'import "../server/app.js";\n',
      "server/real.ts": "export {};\n",
    }, baseline());
    symlinkSync("./real.ts", path.join(tree.root, "server/app.ts"), "file");
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "integrity: server/app.ts 非可扫描普通源码/目录（symlink），代码树禁链接或非普通文件",
    );
    expect(result.stderr).toContain(
      "integrity: shared/types.ts:1 引用 ../server/app.js 命中不可采信候选 server/app.ts（symlink），禁静默丢边或回退",
    );
    expect(result.stderr).not.toContain("layer: shared/types.ts");
  });

  it("blocks any dependency cycle with zero tolerance", () => {
    const pair = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "import \"./a.js\";\n",
      },
      baseline(),
    );
    const pairRun = run(pair.root, pair.baselinePath);
    expect(pairRun.status).toBe(1);
    expect(pairRun.stderr).toContain("cycle: [server/a.ts, server/b.ts]");
    expect(pairRun.stderr).toContain("必须为 0 环");

    const ring = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "import \"./c.js\";\n",
        "server/c.ts": "import \"./a.js\";\n",
      },
      baseline(),
    );
    const ringRun = run(ring.root, ring.baselinePath);
    expect(ringRun.status).toBe(1);
    expect(ringRun.stderr).toContain("server/a.ts, server/b.ts, server/c.ts");
  });

  it("blocks cross-layer edges with file:line and no baseline exemption", () => {
    const cases: Array<{
      key: "domainToPaseo" | "domainToDrivers" | "driversToDomain" | "domainToApiPresent" | "serviceToRouteModule" | "paseoToDomain";
      edge: string;
      files: Record<string, string>;
    }> = [
      {
        key: "domainToDrivers",
        edge: "server/domain/core.ts -> server/drivers/webhook.ts",
        files: { "server/domain/core.ts": "import '../drivers/webhook.js';", "server/drivers/webhook.ts": "export {}" },
      },
      {
        key: "driversToDomain",
        edge: "server/drivers/webhook.ts -> server/domain/core.ts",
        files: { "server/drivers/webhook.ts": "import '../domain/core.js';", "server/domain/core.ts": "export {}" },
      },
      {
        key: "domainToPaseo" as const,
        edge: "server/domain/core.ts -> server/paseo/bridge.ts",
        files: {
          "server/domain/core.ts": "import \"../paseo/bridge.js\";\n",
          "server/paseo/bridge.ts": "export {}\n",
        },
      },
      {
        key: "domainToApiPresent" as const,
        edge: "server/domain/core.ts -> server/app.ts",
        files: {
          "server/domain/core.ts": "import \"../app.js\";\n",
          "server/app.ts": "export {}\n",
        },
      },
      {
        key: "serviceToRouteModule" as const,
        edge: "server/worker.ts -> server/app.ts",
        files: {
          "server/worker.ts": "import \"./app.js\";\n",
          "server/app.ts": "export function mountApp() {}\n",
        },
      },
      {
        key: "paseoToDomain" as const,
        edge: "server/paseo/bridge.ts -> server/domain/core.ts",
        files: {
          "server/paseo/bridge.ts": "import \"../domain/core.js\";\n",
          "server/domain/core.ts": "export {}\n",
        },
      },
    ];

    for (const sample of cases) {
      const added = fixture(sample.files, baseline());
      const addedRun = run(added.root, added.baselinePath);
      expect(addedRun.status).toBe(1);
      expect(addedRun.stderr).toContain(`cross:${sample.key}: ${sample.edge} 出现 1 次，只允许 0 次`);
      expect(addedRun.stderr).toContain(`${sample.edge.split(" -> ")[0]}:1`);
    }

    const repeated = fixture(
      {
        "server/domain/core.ts": "import \"../paseo/bridge.js\";\nimport \"../paseo/bridge.js\";\n",
        "server/paseo/bridge.ts": "export {}\n",
      },
      baseline(),
    );
    const repeatedRun = run(repeated.root, repeated.baselinePath);
    expect(repeatedRun.status).toBe(1);
    expect(repeatedRun.stderr).toContain("出现 2 次，只允许 0 次");
    expect(repeatedRun.stderr).toContain("server/domain/core.ts:1");
    expect(repeatedRun.stderr).toContain("server/domain/core.ts:2");
  });

  it("reports both domain-to-Paseo specifier lines in the gate and metrics without a tsconfig", () => {
    const tree = fixture({
      "server/domain/core.ts": [
        "import {",
        "  bridge,",
        '} from "../paseo/bridge.js";',
        'export type Bridge = import("../paseo/bridge.js").Bridge;',
        "",
      ].join("\n"),
      "server/paseo/bridge.ts": "export const bridge = 1;\nexport type Bridge = number;\n",
    }, baseline());
    const gate = run(tree.root, tree.baselinePath);
    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(
      "cross:domainToPaseo: server/domain/core.ts -> server/paseo/bridge.ts 出现 2 次，只允许 0 次",
    );
    expect(gate.stderr).toContain('（server/domain/core.ts:3 引用 ../paseo/bridge.js；server/domain/core.ts:4 引用 ../paseo/bridge.js）');

    const metrics = readMetrics(tree.root);
    expect(Object.keys(metrics).sort()).toEqual([
      "cjk", "cycles", "duplicateHelpers", "edges", "errors", "limitations", "processEnv", "scope",
      "source", "tests", "unresolvedRelativeImports", "zeroReferenceExports",
    ]);
    expect(metrics).toHaveProperty("edges.domainToPaseo", [3, 4].map((line) => ({
      from: "server/domain/core.ts",
      to: "server/paseo/bridge.ts",
      specifier: "../paseo/bridge.js",
      line,
    })));
  });

  it("allows requiredText outside server/http/validate.ts and does not report it as a copy", () => {
    const tree = fixture({
      "server/events/adapters.ts": 'export function requiredText() { return "event"; }\n',
    }, baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const { duplicateHelpers } = readMetrics(tree.root);
    expect(duplicateHelpers).not.toHaveProperty("requiredText");
  });

  it("allows a paseo adapter to depend on a domain port and still blocks the other directions", () => {
    const allowed = fixture(
      {
        "server/domain/ports/paseo.ts": "export type CatalogProject = { id: string };\n",
        "server/paseo/official.ts": "import type { CatalogProject } from \"../domain/ports/paseo.js\";\n",
      },
      baseline(),
    );
    const allowedRun = run(allowed.root, allowed.baselinePath);
    expect(allowedRun.status).toBe(0);
    expect(allowedRun.stderr).toBe("");

    const intoDomain = fixture(
      {
        "server/domain/core.ts": "export {}\n",
        "server/paseo/bridge.ts": "import \"../domain/core.js\";\n",
      },
      baseline(),
    );
    const intoDomainRun = run(intoDomain.root, intoDomain.baselinePath);
    expect(intoDomainRun.status).toBe(1);
    expect(intoDomainRun.stderr).toContain("cross:paseoToDomain: server/paseo/bridge.ts -> server/domain/core.ts 出现 1 次，只允许 0 次");

    const portOut = fixture(
      {
        "server/domain/ports/paseo.ts": "import \"../../paseo/official.js\";\n",
        "server/paseo/official.ts": "export {}\n",
      },
      baseline(),
    );
    const portOutRun = run(portOut.root, portOut.baselinePath);
    expect(portOutRun.status).toBe(1);
    expect(portOutRun.stderr).toContain("cross:domainToPaseo: server/domain/ports/paseo.ts -> server/paseo/official.ts 出现 1 次，只允许 0 次");
  });

  it("blocks new files over 800 lines and legacy exceptions over their capped maxLines", () => {
    const swapped = fixture(
      { "server/other.ts": lines(801) },
      baseline({ over800: { "server/big.ts": exception(900) } }),
    );
    const swappedRun = run(swapped.root, swapped.baselinePath);
    expect(swappedRun.status).toBe(1);
    expect(swappedRun.stderr).toContain("over800: server/other.ts 为 801 行，超过 800 且不在基线例外中");

    const exact = fixture(
      { "server/big.ts": lines(801), "server/edge.ts": lines(800) },
      baseline({ over800: { "server/big.ts": exception(801) } }),
    );
    expect(run(exact.root, exact.baselinePath).status).toBe(0);

    const longer = fixture(
      { "server/big.ts": lines(802) },
      baseline({ over800: { "server/big.ts": exception(801) } }),
    );
    const longerRun = run(longer.root, longer.baselinePath);
    expect(longerRun.status).toBe(1);
    expect(longerRun.stderr).toContain("over800: server/big.ts 为 802 行，超过受控例外上限 801");
  });

  it("rejects more than three over800 exceptions and invalid exception entries", () => {
    const tooMany = fixture(
      {},
      baseline({
        over800: {
          "server/a.ts": exception(801),
          "server/b.ts": exception(801),
          "server/c.ts": exception(801),
          "server/d.ts": exception(801),
        },
      }),
    );
    const tooManyRun = run(tooMany.root, tooMany.baselinePath);
    expect(tooManyRun.status).toBe(1);
    expect(tooManyRun.stderr).toContain("over800 受控例外最多 3 个，当前 4 个");

    const noReason = fixture({}, baseline({ over800: { "server/big.ts": { maxLines: 900 } } }));
    const noReasonRun = run(noReason.root, noReason.baselinePath);
    expect(noReasonRun.status).toBe(1);
    expect(noReasonRun.stderr).toContain('over800 "server/big.ts" 必须写明非空 reason');

    const blankReason = fixture({}, baseline({ over800: { "server/big.ts": { maxLines: 900, reason: "  " } } }));
    expect(run(blankReason.root, blankReason.baselinePath).stderr).toContain("必须写明非空 reason");

    const lowCap = fixture(
      { "server/big.ts": lines(801) },
      baseline({ over800: { "server/big.ts": { maxLines: 800, reason: "x" } } }),
    );
    const lowCapRun = run(lowCap.root, lowCap.baselinePath);
    expect(lowCapRun.status).toBe(1);
    expect(lowCapRun.stderr).toContain("maxLines 必须是大于 800 的整数");
  });

  it.each(helperNames)("blocks local validation helper %s outside server/http/validate.ts", (name) => {
    const copy = fixture(
      { "server/dup.ts": `export function ${name}() {\n  return 1;\n}\n` },
      baseline(),
    );
    const copyRun = run(copy.root, copy.baselinePath);
    expect(copyRun.status, copyRun.stderr).toBe(1);
    expect(copyRun.stderr).toContain(`helper: server/dup.ts:1 定义了本地校验原语 ${name}，`);
  });

  it("allows local validation helpers defined in server/http/validate.ts", () => {
    const centralized = fixture(
      {
        "server/http/validate.ts": helperNames
          .map((name) => `export function ${name}() {\n  return 1;\n}\n`)
          .join(""),
      },
      baseline(),
    );
    const centralizedRun = run(centralized.root, centralized.baselinePath);
    expect(centralizedRun.status, centralizedRun.stderr).toBe(0);
    expect(centralizedRun.stderr).toBe("");
  });

  it("ignores local validation helper names in comments and strings", () => {
    const decoys = fixture(
      {
        "server/notes.ts": [
          "// function text() {}",
          "/* function requiredRunId() {} */",
          "export const sample = \"function parseStatus() {}\";",
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const decoysRun = run(decoys.root, decoys.baselinePath);
    expect(decoysRun.status, decoysRun.stderr).toBe(0);
    expect(decoysRun.stderr).toBe("");
  });

  it("blocks process.env outside server/config.ts and server/windows-native.ts", () => {
    const leak = fixture(
      {
        "server/leak.ts": "export const ok = 1;\nexport const leaked = process.env.FOLIO_TOKEN;\n",
      },
      baseline(),
    );
    const leakRun = run(leak.root, leak.baselinePath);
    expect(leakRun.status).toBe(1);
    expect(leakRun.stderr).toContain("env: server/leak.ts:2");
    expect(leakRun.stderr).toContain("process.env");

    const allowed = fixture(
      {
        "server/config.ts": "export const root = process.env.FOLIO_HOME;\n",
        "server/windows-native.ts": "export const root = process.env.SystemRoot;\n",
        "server/notes.ts": "// process.env in a comment\nexport const sample = \"process.env\";\n",
        "cli/main.ts": "export const value = process.env.FOLIO_TOKEN;\n",
      },
      baseline(),
    );
    const allowedRun = run(allowed.root, allowed.baselinePath);
    expect(allowedRun.status).toBe(0);
    expect(allowedRun.stderr).toBe("");
  });

  it("blocks native select/details and hard-coded CSS colors with file:line", () => {
    const bad = fixture(
      {
        "client/src/components/form.tsx": [
          "export function Form() {",
          '  return (<select name="choice" />);',
          "}",
        ].join("\n") + "\n",
        "client/src/components/panel.tsx": [
          "export function Panel() {",
          "  return (<details open><summary>hi</summary></details>);",
          "}",
        ].join("\n") + "\n",
        "client/src/styles/app.css": [
          ".card {",
          "  color: #123;",
          "  background: rgb(1, 2, 3);",
          "  border-color: rgba(1, 2, 3, .5);",
          "  outline-color: hsl(210 40% 98%);",
          "  fill: hsla(0, 100%, 50%, .5);",
          "  stroke: #ffff;",
          "  box-shadow: 0 0 0 #123456;",
          "  accent-color: #12345678;",
          "}",
        ].join("\n") + "\n",
        "client/src/styles.css": ".root {\n  color: #abc;\n}\n",
        "client/src/styles/tokens.css": ":root {\n  --primary: #ff0000;\n}\n",
      },
      baseline(),
    );
    const badRun = run(bad.root, bad.baselinePath);
    expect(badRun.status).toBe(1);
    expect(badRun.stderr).toContain("ui:select: client/src/components/form.tsx:2");
    expect(badRun.stderr).toContain("ui:disclosure: client/src/components/panel.tsx:2");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:2 使用了硬编码颜色 #123");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:3 使用了硬编码颜色 rgb(");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:4 使用了硬编码颜色 rgba(");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:5 使用了硬编码颜色 hsl(");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:6 使用了硬编码颜色 hsla(");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:7 使用了硬编码颜色 #ffff");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:8 使用了硬编码颜色 #123456");
    expect(badRun.stderr).toContain("ui:color: client/src/styles/app.css:9 使用了硬编码颜色 #12345678");
    expect(badRun.stderr).toContain("ui:color: client/src/styles.css:2 使用了硬编码颜色 #abc");
    expect(badRun.stderr).not.toContain("client/src/styles/tokens.css");
  });

  it("allows ui primitives, tokens, comments, strings, svg data urls, selectors, and hsl(var(...))", () => {
    const allowed = fixture(
      {
        "client/src/components/ui/select.tsx":
          "export function Select() {\n  return <select><option>a</option></select>;\n}\n",
        "client/src/components/ui/disclosure.tsx":
          "export function Disclosure() {\n  return <details><summary>a</summary></details>;\n}\n",
        "client/src/styles/tokens.css": [
          ":root {",
          "  --primary: #123456;",
          "  --ring: rgb(1, 2, 3);",
          "  --muted: hsl(210 40% 98%);",
          "}",
        ].join("\n") + "\n",
        "client/src/styles/app.css": [
          "/* color: #fff; background: rgb(1, 2, 3); border: hsl(0 0% 0%); */",
          '/* background-image: url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E"); */',
          ".icon {",
          `  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Cpath fill='#ff0000'/%3E%3C/svg%3E");`,
          "  border-color: hsl(var(--border));",
          "  background: hsl(var(--primary) / .16);",
          "}",
          "#feed {",
          "  color: var(--foreground);",
          "}",
        ].join("\n") + "\n",
        "client/src/styles/base/theme.css": ".x {\n  color: hsl(var(--border));\n}\n",
        "client/src/styles.css":
          ".y {\n  background-image: url('data:image/svg+xml;utf8,<svg fill=\"#fff\"></svg>');\n}\n",
        "client/src/components/view.tsx": [
          "// <select><details>",
          "/* <select /> <details /> */",
          'export const raw = "<select><details>";',
          "export const tpl = `<select><details>`;",
          "export const okay = '<selected>';",
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const allowedRun = run(allowed.root, allowed.baselinePath);
    expect(allowedRun.status).toBe(0);
    expect(allowedRun.stderr).toBe("");
  });

  it("rejects missing or invalid AGENTS.md index paths", () => {
    const missing = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    rmSync(path.join(missing.root, "AGENTS.md"));
    const missingRun = run(missing.root, missing.baselinePath);
    expect(missingRun.status).toBe(1);
    expect(missingRun.stderr).toContain("docs: 找不到 AGENTS.md");

    const noSection = fixture(
      {
        "AGENTS.md": "# AGENTS\n\n## Layout\n\nNo index here.\n",
        "shared/types.ts": "export {}\n",
      },
      baseline(),
    );
    const noSectionRun = run(noSection.root, noSection.baselinePath);
    expect(noSectionRun.status).toBe(1);
    expect(noSectionRun.stderr).toContain('缺少 "## Where to Edit" 章节');

    const brokenLink = fixture(
      {
        "AGENTS.md": [
          "# AGENTS",
          "## Where to Edit",
          "Start from [workflow](server/domain/workflow/README.md).",
          "| 改动 | 先改这些路径 |",
          "| --- | --- |",
          "| 任务 | `shared/types.ts` |",
        ].join("\n") + "\n",
        "shared/types.ts": "export {}\n",
      },
      baseline(),
    );
    const brokenLinkRun = run(brokenLink.root, brokenLink.baselinePath);
    expect(brokenLinkRun.status).toBe(1);
    expect(brokenLinkRun.stderr).toContain("docs: AGENTS.md 链接 server/domain/workflow/README.md 不存在");

    const brokenTable = fixture(
      {
        "AGENTS.md": [
          "## Where to Edit",
          "| 改动 | 先改这些路径 |",
          "| --- | --- |",
          "| 任务 | `server/missing.ts` |",
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const brokenTableRun = run(brokenTable.root, brokenTable.baselinePath);
    expect(brokenTableRun.status).toBe(1);
    expect(brokenTableRun.stderr).toContain("docs: AGENTS.md 索引表路径 server/missing.ts 不存在");

    const trailingSlashOnFile = fixture(
      {
        "AGENTS.md": [
          "## Where to Edit",
          "| 改动 | 先改这些路径 |",
          "| --- | --- |",
          "| 任务 | `shared/types.ts/` |",
        ].join("\n") + "\n",
        "shared/types.ts": "export {}\n",
      },
      baseline(),
    );
    const trailingRun = run(trailingSlashOnFile.root, trailingSlashOnFile.baselinePath);
    expect(trailingRun.status).toBe(1);
    expect(trailingRun.stderr).toContain("必须指向目录");

    const traversal = fixture(
      {
        "AGENTS.md": [
          "## Where to Edit",
          "| 改动 | 先改这些路径 |",
          "| --- | --- |",
          "| 任务 | `../escape.ts` |",
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const traversalRun = run(traversal.root, traversal.baselinePath);
    expect(traversalRun.status).toBe(1);
    expect(traversalRun.stderr).toContain("不得包含路径穿越");

    const empty = fixture(
      { "AGENTS.md": "## Where to Edit\n\nNo paths at all.\n" },
      baseline(),
    );
    const emptyRun = run(empty.root, empty.baselinePath);
    expect(emptyRun.status).toBe(1);
    expect(emptyRun.stderr).toContain("docs: AGENTS.md 索引表未解析到任何仓库路径");
  });

  it("accepts AGENTS.md index paths and links that exist inside the section only", () => {
    const valid = fixture(
      {
        "AGENTS.md": [
          "# AGENTS",
          "## Where to Edit (改 X 去哪里)",
          "Start from [workflow](server/domain/workflow/README.md) and [store](server/store/README.md).",
          "| 改动 | 先改这些路径 |",
          "| --- | --- |",
          "| 工作流 | `server/domain/workflow/engine.ts` |",
          "| 存储 | `server/store/`, `shared/types.ts` |",
          "## Other",
          "Broken outside section: [nope](does/not/exist.md)",
        ].join("\n") + "\n",
        "server/domain/workflow/README.md": "# workflow\n",
        "server/domain/workflow/engine.ts": "export {}\n",
        "server/store/README.md": "# store\n",
        "shared/types.ts": "export {}\n",
      },
      baseline(),
    );
    const validRun = run(valid.root, valid.baselinePath);
    expect(validRun.status).toBe(0);
    expect(validRun.stderr).toBe("");
  });

  it("treats every server/api module as route layer", () => {
    const domainImport = fixture(
      {
        "server/domain/core.ts": "import \"../api/human/tasks.js\";\n",
        "server/api/human/tasks.ts": "export function mountHumanTasksApi() {}\n",
      },
      baseline(),
    );
    const domainRun = run(domainImport.root, domainImport.baselinePath);
    expect(domainRun.status).toBe(1);
    expect(domainRun.stderr).toContain(
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/human/tasks.ts 出现 1 次，只允许 0 次",
    );

    // Helper modules under server/api/ export no mount*; the prefix decides, not the name.
    const domainHelper = fixture(
      {
        "server/domain/core.ts": "import \"../api/human/context.js\";\n",
        "server/api/human/context.ts": "export const cookie = \"x\";\n",
      },
      baseline(),
    );
    expect(run(domainHelper.root, domainHelper.baselinePath).stderr).toContain(
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/human/context.ts 出现 1 次，只允许 0 次",
    );

    const serviceImport = fixture(
      {
        "server/service.ts": "import \"./api/human/tasks.js\";\n",
        "server/api/human/tasks.ts": "export function mountHumanTasksApi() {}\n",
      },
      baseline(),
    );
    const serviceRun = run(serviceImport.root, serviceImport.baselinePath);
    expect(serviceRun.status).toBe(1);
    expect(serviceRun.stderr).toContain(
      "cross:serviceToRouteModule: server/service.ts -> server/api/human/tasks.ts 出现 1 次，只允许 0 次",
    );

    // The DTO presenters and the agent API are route layer too, not just human routes.
    const domainPresent = fixture(
      {
        "server/domain/core.ts": "import \"../api/present.js\";\n",
        "server/api/present.ts": "export const presented = 1;\n",
      },
      baseline(),
    );
    expect(run(domainPresent.root, domainPresent.baselinePath).stderr).toContain(
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/present.ts 出现 1 次，只允许 0 次",
    );

    const domainAgentMcp = fixture(
      {
        "server/domain/core.ts": "import \"../api/agent/mcp.js\";\n",
        "server/api/agent/mcp.ts": "export function mountAgentMcp() {}\n",
      },
      baseline(),
    );
    expect(run(domainAgentMcp.root, domainAgentMcp.baselinePath).stderr).toContain(
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/agent/mcp.ts 出现 1 次，只允许 0 次",
    );

    const serviceAgentOps = fixture(
      {
        "server/service.ts": "import \"./api/agent/ops.js\";\n",
        "server/api/agent/ops.ts": "export const readTaskContext = 1;\n",
      },
      baseline(),
    );
    expect(run(serviceAgentOps.root, serviceAgentOps.baselinePath).stderr).toContain(
      "cross:serviceToRouteModule: server/service.ts -> server/api/agent/ops.ts 出现 1 次，只允许 0 次",
    );

    const legal = fixture(
      {
        "server/app.ts": "import \"./api/human/tasks.js\";\nimport \"./api/human/links.js\";\n",
        "server/api/human/tasks.ts": "import \"./context.js\";\nexport function mountHumanTasksApi() {}\n",
        "server/api/human/links.ts": "import \"./context.js\";\nexport function mountHumanLinksApi() {}\n",
        "server/api/human/context.ts": "export const cookie = \"x\";\n",
        "server/service.ts": "export {}\n",
      },
      baseline(),
    );
    const legalRun = run(legal.root, legal.baselinePath);
    expect(legalRun.status).toBe(0);
    expect(legalRun.stderr).toBe("");
  });

  it("reports every violation instead of stopping at the first", () => {
    const both = fixture(
      {
        "shared/types.ts": "import \"../server/app.js\";\n",
        "server/app.ts": "export {}\n",
        "server/new.ts": lines(801),
        "server/leak.ts": "export const leaked = process.env.FOLIO_TOKEN;\n",
      },
      baseline(),
    );
    const result = run(both.root, both.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("shared 只能依赖 shared");
    expect(result.stderr).toContain("server/new.ts 为 801 行");
    expect(result.stderr).toContain("env: server/leak.ts:1");
  });

  it("rejects legacy, missing, corrupt, or illegal baselines", () => {
    const tree = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    const missing = run(tree.root, path.join(tree.root, "missing.json"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("baseline: 找不到基线文件");

    const corrupt = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    writeFileSync(corrupt.baselinePath, "{");
    const corruptRun = run(corrupt.root, corrupt.baselinePath);
    expect(corruptRun.status).toBe(1);
    expect(corruptRun.stderr).toContain("baseline: 基线不是合法 JSON");

    const legacy = fixture(
      { "shared/types.ts": "export {}\n" },
      baseline({
        version: 1,
        extra: {
          cycles: [],
          crossLayerEdges: {
            domainToPaseo: [],
            domainToApiPresent: [],
            serviceToRouteModule: [],
            paseoToDomain: [],
          },
        },
      }),
    );
    const legacyRun = run(legacy.root, legacy.baselinePath);
    expect(legacyRun.status).toBe(1);
    expect(legacyRun.stderr).toContain("version 必须为 2");
    expect(legacyRun.stderr).toContain("已废弃字段 cycles");
    expect(legacyRun.stderr).toContain("已废弃字段 crossLayerEdges");

    const withCycles = fixture(
      { "shared/types.ts": "export {}\n" },
      baseline({ extra: { cycles: [["server/a.ts", "server/b.ts"]] } }),
    );
    const withCyclesRun = run(withCycles.root, withCycles.baselinePath);
    expect(withCyclesRun.status).toBe(1);
    expect(withCyclesRun.stderr).toContain("已废弃字段 cycles");

    const withCross = fixture(
      { "shared/types.ts": "export {}\n" },
      baseline({
        extra: {
          crossLayerEdges: {
            domainToPaseo: ["server/domain/core.ts -> server/paseo/bridge.ts"],
            domainToApiPresent: [],
            serviceToRouteModule: [],
            paseoToDomain: [],
          },
        },
      }),
    );
    const withCrossRun = run(withCross.root, withCross.baselinePath);
    expect(withCrossRun.status).toBe(1);
    expect(withCrossRun.stderr).toContain("已废弃字段 crossLayerEdges");

    const badCommit = fixture({ "shared/types.ts": "export {}\n" }, baseline({ baseCommit: "abc" }));
    const badCommitRun = run(badCommit.root, badCommit.baselinePath);
    expect(badCommitRun.status).toBe(1);
    expect(badCommitRun.stderr).toContain("baseCommit 必须是 40 位十六进制提交号");

    const raised = fixture({ "shared/types.ts": "export {}\n" }, baseline({ maxFileLines: 900 }));
    const raisedRun = run(raised.root, raised.baselinePath);
    expect(raisedRun.status).toBe(1);
    expect(raisedRun.stderr).toContain("maxFileLines 必须为 800");
  });

  it("flags unreferenced code links and excluded-directory references, and allows clean resolution", () => {
    const linkOnly = fixture({ "tests/real.ts": "export {};\n" }, baseline());
    symlinkSync("./real.ts", path.join(linkOnly.root, "tests/leak.test.ts"), "file");
    const linkRun = run(linkOnly.root, linkOnly.baselinePath);
    expect(linkRun.status).toBe(1);
    expect(linkRun.stderr).toContain(
      "integrity: tests/leak.test.ts 非可扫描普通源码/目录（symlink），代码树禁链接或非普通文件",
    );

    const excluded = fixture(
      {
        "server/a.ts": 'import "../dist/app.js";\n',
        "dist/app.js": "export {};\n",
      },
      baseline(),
    );
    const excludedRun = run(excluded.root, excluded.baselinePath);
    expect(excludedRun.status).toBe(1);
    expect(excludedRun.stderr).toContain(
      "integrity: server/a.ts:1 引用 ../dist/app.js 命中不可采信候选 dist/app.js（excluded），禁静默丢边或回退",
    );

    const clean = fixture(
      {
        "shared/a.ts": 'import "./b.js";\n',
        "shared/b.ts": "export {};\n",
        "server/a.ts": 'import "./missing.js";\n',
      },
      baseline(),
    );
    const cleanRun = run(clean.root, clean.baselinePath);
    expect(cleanRun.status).toBe(0);
    expect(cleanRun.stderr).toBe("");
  });

  it("rejects disallowed import suffixes across server, shared, cli, and client code", () => {
    const serverTree = fixture(
      {
        "server/bad.ts": [
          'import "./worker/./missing/./foo.config";',
          'import "./b.ts";',
          'import "./b.mts";',
          'import "./b.cts";',
          'import "./b.tsx";',
          'import "./b.jsx";',
          'import "./b.cjs";',
          'import "./help.txt";',
          'import "./missing";',
        ].join("\n") + "\n",
        "server/b.ts": "export {};\n",
        "server/b.mts": "export {};\n",
        "server/b.cts": "export {};\n",
        "server/b.tsx": "export {};\n",
        "server/b.jsx": "export {};\n",
        "server/b.cjs": "export {};\n",
        "server/help.txt": "help\n",
      },
      baseline(),
    );
    const serverRun = run(serverTree.root, serverTree.baselinePath);
    expect(serverRun.status).toBe(1);
    for (const line of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      expect(serverRun.stderr).toContain(`suffix: server/bad.ts:${line}`);
    }
    expect(serverRun.stderr).toContain("./worker/./missing/./foo.config");
    expect(serverRun.stderr).toContain("./help.txt");

    const sharedTree = fixture(
      {
        "shared/bad.ts": 'import "./b.ts";\n',
        "shared/b.ts": "export {};\n",
      },
      baseline(),
    );
    const sharedRun = run(sharedTree.root, sharedTree.baselinePath);
    expect(sharedRun.status).toBe(1);
    expect(sharedRun.stderr).toContain("suffix: shared/bad.ts:1");
    expect(sharedRun.stderr).toContain("./b.ts");

    const cliTree = fixture(
      {
        "cli/folio.mjs": 'import "./folio.ts";\nawait import("./other.ts");\n',
        "cli/folio.ts": "export {};\n",
        "cli/other.ts": "export {};\n",
      },
      baseline(),
    );
    const cliRun = run(cliTree.root, cliTree.baselinePath);
    expect(cliRun.status).toBe(1);
    expect(cliRun.stderr).toContain("suffix: cli/folio.mjs:1");
    expect(cliRun.stderr).toContain("suffix: cli/folio.mjs:2");
    expect(cliRun.stderr).toContain("./folio.ts");
    expect(cliRun.stderr).toContain("./other.ts");

    const resolveTree = fixture(
      {
        "server/resolve.ts": [
          'export const a = import.meta.resolve("./b.ts");',
          'export const b = import.meta.resolve("./missing");',
          'export const c = import.meta.resolve("./missing.txt");',
          'export const d = import.meta.resolve("./out.txt");',
        ].join("\n") + "\n",
        "server/b.ts": "export {};\n",
      },
      baseline(),
    );
    symlinkSync("/etc/hosts", path.join(resolveTree.root, "server/out.txt"), "file");
    const resolveRun = run(resolveTree.root, resolveTree.baselinePath);
    expect(resolveRun.status).toBe(1);
    for (const line of [1, 2, 3, 4]) {
      expect(resolveRun.stderr).toContain(`suffix: server/resolve.ts:${line}`);
    }

    const clientTree = fixture(
      {
        "client/src/ui.tsx": [
          'import "./other.js";',
          'import "@shared/errors.js";',
          'export const resolved = import.meta.resolve("./panel.js");',
        ].join("\n") + "\n",
        "client/src/other.ts": "export {};\n",
        "client/src/panel.tsx": "export {};\n",
        "shared/errors.ts": "export {};\n",
      },
      baseline(),
    );
    const clientRun = run(clientTree.root, clientTree.baselinePath);
    expect(clientRun.status).toBe(1);
    for (const line of [1, 2, 3]) {
      expect(clientRun.stderr).toContain(`suffix: client/src/ui.tsx:${line}`);
    }
    expect(clientRun.stderr).toContain("./other.js");
    expect(clientRun.stderr).toContain("@shared/errors.js");
    expect(clientRun.stderr).toContain("./panel.js");
  }, 20_000);

  it("allows .js/.mjs/.json loads, the CLI entry dynamic import, and client extensionless aliases", () => {
    const tree = fixture(
      {
        "server/a.ts": 'import "./b.js";\nimport "@shared/errors.js";\nimport "./data.json";\nimport "./utilities.mjs";\n',
        "server/b.ts": "export {};\n",
        "server/data.json": '{"ok":true}\n',
        "server/utilities.mjs": "export {};\n",
        "shared/errors.ts": "export {};\n",
        "shared/a.ts": 'import "@shared/errors.js";\n',
        "cli/folio.mjs": 'import { register } from "tsx/esm/api";\nregister();\n// keep line 4\nawait import("./folio.ts");\n',
        "cli/folio.ts": "export {};\n",
        "client/src/ui.tsx": 'import "./probe";\nimport "@shared/errors";\n',
        "client/src/probe.ts": "export {};\n",
      },
      baseline(),
    );
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("allows real non-code lookups and package imports", () => {
    const tree = fixture(
      {
        "client/src/ui.tsx": [
          'import "./styles.css";',
          'import "./a.module.css";',
          'import "./icon.svg?url";',
          'import "highlight.js";',
          'import "socket.io-client";',
        ].join("\n") + "\n",
        "client/src/styles.css": ".x{}\n",
        "client/src/a.module.css": ".y{}\n",
        "client/src/icon.svg": "<svg/>\n",
        "server/a.ts": [
          'export const a = import.meta.resolve("./help.txt");',
          'export const b = import.meta.resolve("./template.md?raw");',
          'export const c = import.meta.resolve("./schema.sql");',
          'export const d = import.meta.resolve("./notice.txt");',
        ].join("\n") + "\n",
        "server/help.txt": "help\n",
        "server/template.md": "# t\n",
        "server/schema.sql": "select 1;\n",
        "server/notice.txt": "notice\n",
      },
      baseline(),
    );
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("trusts the thin CLI entry and prioritizes linked candidates over fallback", () => {
    const linkedEntry = fixture(
      {
        "cli/real.ts": 'import "../server/app.js";\n',
        "server/app.ts": "export {};\n",
      },
      baseline(),
    );
    symlinkSync("./real.ts", path.join(linkedEntry.root, "cli/folio-thin.ts"), "file");
    const linkedRun = run(linkedEntry.root, linkedEntry.baselinePath);
    expect(linkedRun.status).toBe(1);
    expect(linkedRun.stderr).toContain(
      "thin-cli: cli/folio-thin.ts 入口存在但非可扫描普通源码（symlink），禁链接或非普通文件作入口",
    );

    const masked = fixture(
      {
        "cli/folio-thin.ts": 'import "./agent-tool.js";\n',
        "cli/agent-tool.ts": "export {};\n",
        "server/app.ts": "export {};\n",
      },
      baseline(),
    );
    symlinkSync("../server/app.ts", path.join(masked.root, "cli/agent-tool.js"), "file");
    const maskedRun = run(masked.root, masked.baselinePath);
    expect(maskedRun.status).toBe(1);
    expect(maskedRun.stderr).toContain(
      "thin-cli: cli/folio-thin.ts:1 无法信任本地依赖 ./agent-tool.js（优先候选 cli/agent-tool.js 为 symlink，非普通源码，禁回退）",
    );

    const controls: Array<Record<string, string>> = [
      { "shared/types.ts": "export {}\n" },
      {
        "cli/folio-thin.ts": 'import "./agent-tool.js";\n',
        "cli/agent-tool.ts": "export {};\n",
      },
      {
        "cli/folio-thin.ts": 'import "./meta.json";\nimport "../shared/meta.json";\n',
        "cli/meta.json": "{}\n",
        "shared/meta.json": "{}\n",
      },
    ];
    for (const files of controls) {
      const tree = fixture(files, baseline());
      const result = run(tree.root, tree.baselinePath);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
    }
  }, 20_000);

  it("rejects thin CLI aliases, linked cross-boundary JSON, linked closures, and unresolved JSON", () => {
    const aliases = fixture(
      {
        "cli/folio-thin.ts": 'import "@shared/meta.json";\nimport "@shared/env-contract.js";\nimport "@/ui";\n',
        "shared/meta.json": "{}\n",
        "shared/env-contract.ts": "export {};\n",
        "client/src/ui.tsx": "export {};\n",
      },
      baseline(),
    );
    const aliasRun = run(aliases.root, aliases.baselinePath);
    expect(aliasRun.status).toBe(1);
    for (const line of [1, 2, 3]) {
      expect(aliasRun.stderr).toContain(`thin-cli: cli/folio-thin.ts:${line}`);
    }
    expect(aliasRun.stderr).toMatch(/未配置.*别名/);

    const linkedMeta = fixture(
      {
        "cli/folio-thin.ts": 'import "./meta.json";\n',
        "server/meta.json": "{}\n",
      },
      baseline(),
    );
    symlinkSync("../server/meta.json", path.join(linkedMeta.root, "cli/meta.json"), "file");
    const linkedMetaRun = run(linkedMeta.root, linkedMeta.baselinePath);
    expect(linkedMetaRun.status).toBe(1);
    expect(linkedMetaRun.stderr).toContain("thin-cli: cli/folio-thin.ts:1");
    expect(linkedMetaRun.stderr).toContain("server/meta.json");
    expect(linkedMetaRun.stderr).toMatch(/跨界|跨出/);

    const linkedDir = fixture(
      {
        "cli/folio-thin.ts": 'import "./linked/meta.json";\n',
        "server/meta.json": "{}\n",
      },
      baseline(),
    );
    symlinkSync("../server", path.join(linkedDir.root, "cli/linked"), "dir");
    const linkedDirRun = run(linkedDir.root, linkedDir.baselinePath);
    expect(linkedDirRun.status).toBe(1);
    expect(linkedDirRun.stderr).toContain("thin-cli: cli/folio-thin.ts:1");
    expect(linkedDirRun.stderr).toContain("server/meta.json");
    expect(linkedDirRun.stderr).toMatch(/跨界|跨出/);

    const direct = fixture(
      {
        "cli/folio-thin.ts": 'import "../server/meta.json";\nimport "../client/src/meta.json";\n',
        "server/meta.json": "{}\n",
        "client/src/meta.json": "{}\n",
      },
      baseline(),
    );
    const directRun = run(direct.root, direct.baselinePath);
    expect(directRun.status).toBe(1);
    for (const line of [1, 2]) {
      expect(directRun.stderr).toContain(`thin-cli: cli/folio-thin.ts:${line}`);
    }
    expect(directRun.stderr).toMatch(/跨界|跨出/);

    const sharedMeta = fixture(
      {
        "shared/a.ts": 'import "./meta.json";\n',
        "server/meta.json": "{}\n",
      },
      baseline(),
    );
    symlinkSync("../server/meta.json", path.join(sharedMeta.root, "shared/meta.json"), "file");
    const sharedMetaRun = run(sharedMeta.root, sharedMeta.baselinePath);
    expect(sharedMetaRun.status).toBe(1);
    expect(sharedMetaRun.stderr).toContain(
      "layer: shared/a.ts:1 引用 ./meta.json（server/meta.json），shared 只能依赖 shared",
    );

    const linkedClosure = fixture(
      {
        "cli/folio-thin.ts": 'import "./leak.js";\nimport "./leak.ts";\n',
        "server/leak.ts": "export {};\n",
      },
      baseline(),
    );
    symlinkSync("../server/leak.ts", path.join(linkedClosure.root, "cli/leak.ts"), "file");
    const linkedClosureRun = run(linkedClosure.root, linkedClosure.baselinePath);
    expect(linkedClosureRun.status).toBe(1);
    expect(linkedClosureRun.stderr).toContain(
      "thin-cli: cli/folio-thin.ts:1 无法信任本地依赖 ./leak.js（优先候选 cli/leak.ts 为 symlink，非普通源码，禁回退）",
    );
    expect(linkedClosureRun.stderr).toContain(
      "thin-cli: cli/folio-thin.ts:2 无法信任本地依赖 ./leak.ts（优先候选 cli/leak.ts 为 symlink，非普通源码，禁回退）",
    );

    const unresolved = fixture(
      {
        "cli/folio-thin.ts": 'import "./outside.json";\nimport "./dist/app.json";\nimport "./missing.json";\n',
        "cli/dist/app.json": "{}\n",
      },
      baseline(),
    );
    const outsideDir = mkdtempSync(path.join(tmpdir(), "folio-arch-outside-"));
    dirs.push(outsideDir);
    const outsideJson = path.join(outsideDir, "outside.json");
    writeFileSync(outsideJson, "{}\n");
    symlinkSync(outsideJson, path.join(unresolved.root, "cli/outside.json"), "file");
    const unresolvedRun = run(unresolved.root, unresolved.baselinePath);
    expect(unresolvedRun.status).toBe(1);
    expect(unresolvedRun.stderr).toContain("thin-cli: cli/folio-thin.ts:1 无法解析本地依赖 ./outside.json");
    expect(unresolvedRun.stderr).toContain("thin-cli: cli/folio-thin.ts:2 无法解析本地依赖 ./dist/app.json");
    expect(unresolvedRun.stderr).toContain("thin-cli: cli/folio-thin.ts:3 无法解析本地依赖 ./missing.json");
  }, 30_000);

  it("rejects resolve-based loaders in the thin CLI closure and allows shadowed names", () => {
    const cases: Array<{ source: string; tokens: RegExp[] }> = [
      {
        source: 'const locate = import.meta.resolve;\nexport const p = locate("./meta.json");\n',
        tokens: [/^thin-cli: cli\/folio-thin\.ts:1 .*import\.meta\.resolve/m, /^thin-cli: cli\/folio-thin\.ts:2 禁定位本地路径/m],
      },
      {
        source: 'const locate = import.meta.resolve;\nexport {};\n',
        tokens: [/import\.meta\.resolve|importMetaResolve/i],
      },
      {
        source: 'const { resolve } = import.meta;\nexport const p = resolve("./meta.json");\n',
        tokens: [/import\.meta\.resolve|importMetaResolve/i],
      },
      {
        source: 'export const p = import.meta.resolve("./meta.json");\n',
        tokens: [/禁定位本地路径/],
      },
      {
        source: 'export const p = require.resolve("./meta.json");\n',
        tokens: [/禁定位本地路径/],
      },
      {
        source: 'const locate = require.resolve;\nexport {};\n',
        tokens: [/require\.resolve|requireResolve/i],
      },
      {
        source: 'const { resolve } = require;\nexport const p = resolve("./meta.json");\n',
        tokens: [/require\.resolve|requireResolve/i],
      },
    ];
    for (const item of cases) {
      const tree = fixture(
        { "cli/folio-thin.ts": item.source, "cli/meta.json": "{}\n" },
        baseline(),
      );
      const result = run(tree.root, tree.baselinePath);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("thin-cli: cli/folio-thin.ts:");
      for (const token of item.tokens) expect(result.stderr).toMatch(token);
      expect(result.stderr).not.toContain("suffix:");
    }

    const shadowed = fixture(
      {
        "cli/folio-thin.ts": [
          'import path from "node:path";',
          "function locate(p: string) {",
          "  return p;",
          "}",
          'export const a = locate("./meta.json");',
          'export const b = path.resolve("./x");',
        ].join("\n") + "\n",
        "cli/meta.json": "{}\n",
      },
      baseline(),
    );
    const shadowedRun = run(shadowed.root, shadowed.baselinePath);
    expect(shadowedRun.status).toBe(0);
    expect(shadowedRun.stderr).toBe("");
  }, 20_000);

  it("rejects node:module, createRequire, getBuiltinModule, require, dynamic imports, and cross-boundary thin imports", () => {
    const moduleOnly = fixture(
      { "cli/folio-thin.ts": 'import { createRequire } from "node:module";\nexport {};\n' },
      baseline(),
    );
    const moduleOnlyRun = run(moduleOnly.root, moduleOnly.baselinePath);
    expect(moduleOnlyRun.status).toBe(1);
    expect(moduleOnlyRun.stderr.match(/thin-cli: /g) ?? []).toHaveLength(1);
    expect(moduleOnlyRun.stderr).toContain("thin-cli: cli/folio-thin.ts:1");
    expect(moduleOnlyRun.stderr).toContain("node:module");

    const cases: Array<{ files: Record<string, string>; line: number; tokens: RegExp[] }> = [
      {
        files: {
          "cli/folio-thin.ts": [
            'import { createRequire } from "node:module";',
            "const require2 = createRequire(import.meta.url);",
            'export const value = require2("./meta.json");',
            "export const copy = value;",
          ].join("\n") + "\n",
          "cli/meta.json": "{}\n",
        },
        line: 2,
        tokens: [/createRequire/],
      },
      {
        files: {
          "cli/folio-thin.ts": 'const { createRequire } = globalThis.process.getBuiltinModule("module");\nconst req = createRequire(import.meta.url);\nexport const value = req("./meta.json");\n',
          "cli/meta.json": "{}\n",
        },
        line: 2,
        tokens: [/createRequire/],
      },
      {
        files: { "cli/folio-thin.ts": 'export const fs = process.getBuiltinModule("fs");\n' },
        line: 1,
        tokens: [/getBuiltinModule/],
      },
      {
        files: { "cli/folio-thin.ts": 'import { default as proc } from "node:process";\nexport const fs = proc.getBuiltinModule("fs");\n' },
        line: 2,
        tokens: [/getBuiltinModule/],
      },
      {
        files: { "cli/folio-thin.ts": 'import { createRequire } from "module";\nexport {};\n' },
        line: 1,
        tokens: [/第三方/, /module/],
      },
      {
        files: { "cli/folio-thin.ts": 'import _ from "lodash";\nexport const x = _;\n' },
        line: 1,
        tokens: [/第三方/, /lodash/],
      },
      {
        files: {
          "cli/folio-thin.ts": 'declare function require(id: string): unknown;\nexport const x = require("./meta.json");\n',
          "cli/meta.json": "{}\n",
        },
        line: 2,
        tokens: [/require/],
      },
      {
        files: {
          "cli/folio-thin.ts": 'export const x = require("./meta.json");\n',
          "cli/meta.json": "{}\n",
        },
        line: 1,
        tokens: [/require/],
      },
      {
        files: {
          "cli/folio-thin.ts": 'import tool = require("./agent-tool.js");\nexport const x = tool;\n',
          "cli/agent-tool.ts": "export {};\n",
        },
        line: 1,
        tokens: [/require|ImportEquals/i],
      },
      {
        files: {
          "cli/folio-thin.ts": 'const specifier = "./agent-tool.js";\nexport const mod = await import(specifier);\n',
          "cli/agent-tool.ts": "export {};\n",
        },
        line: 2,
        tokens: [/动态/],
      },
      {
        files: {
          "cli/folio-thin.ts": 'import "../server/app.js";\n',
          "server/app.ts": "export {};\n",
        },
        line: 1,
        tokens: [/跨界|跨出/],
      },
    ];
    for (const item of cases) {
      const tree = fixture(item.files, baseline());
      const result = run(tree.root, tree.baselinePath);
      expect(result.status, item.files["cli/folio-thin.ts"]).toBe(1);
      const diagnostic = result.stderr.split("\n").find((line) => line.startsWith(`thin-cli: cli/folio-thin.ts:${item.line} `));
      expect(diagnostic, result.stderr).toBeDefined();
      for (const token of item.tokens) expect(diagnostic).toMatch(token);
    }

    const closure = fixture(
      {
        "cli/folio-thin.ts": [
          "export function run() {",
          '  const load = () => require("./meta.json");',
          "  var require = (id: string) => id;",
          "  return load();",
          "}",
        ].join("\n") + "\n",
        "cli/meta.json": "{}\n",
      },
      baseline(),
    );
    const closureRun = run(closure.root, closure.baselinePath);
    expect(closureRun.status).toBe(0);
    expect(closureRun.stderr).toBe("");

    const shadow = fixture(
      {
        "cli/folio-thin.ts": [
          "const require = (id: string) => id;",
          "const resolve = (p: string) => p;",
          'export const a = require("./meta.json");',
          'export const b = resolve("./meta.json");',
        ].join("\n") + "\n",
        "cli/meta.json": "{}\n",
      },
      baseline(),
    );
    const shadowRun = run(shadow.root, shadow.baselinePath);
    expect(shadowRun.status).toBe(0);
    expect(shadowRun.stderr).toBe("");
  }, 30_000);

  it.each<{ name: string; files: Record<string, string>; diagnostic: string }>([
    {
      name: "a third-party import two local hops from the entry",
      files: {
        "cli/agent-tool.ts": 'import "../shared/util.js";\n',
        "shared/util.ts": 'import "yaml";\n',
      },
      diagnostic: "thin-cli: shared/util.ts:1 禁止依赖第三方包 yaml",
    },
    {
      name: "a server import from a reachable CLI module",
      files: {
        "cli/agent-tool.ts": 'import "../server/app.js";\n',
        "server/app.ts": "export {};\n",
      },
      diagnostic: "thin-cli: cli/agent-tool.ts:1 跨界依赖 ../server/app.js（server/app.ts），只允许 cli/shared",
    },
  ])("rejects $name in the thin CLI closure", ({ files, diagnostic }) => {
    const tree = fixture({ "cli/folio-thin.ts": 'import "./agent-tool.js";\n', ...files }, baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.split("\n")).toContain(diagnostic);
    expect(result.stderr).not.toContain("layer:");
  });

  it("allows clean thin closures, node builtins, cli/folio.ts, and server createRequire", () => {
    const tree = fixture(
      {
        "cli/folio-thin.ts": [
          'import "../shared/env-contract.js";',
          'import path from "node:path";',
          'export const tool = await import(`./agent-tool.js`);',
          'export const p = path.join("a", "b");',
        ].join("\n") + "\n",
        "cli/agent-tool.ts": 'import "../shared/env-contract.js";\nexport {};\n',
        "shared/env-contract.ts": "export {};\n",
        "cli/folio.ts": 'export const entry = import.meta.resolve("tsx");\n',
        "server/sdk.ts": [
          'import { createRequire } from "node:module";',
          'import path from "node:path";',
          "export function readInstalledSdkVersion() {",
          "  const require = createRequire(import.meta.url);",
          '  return require.resolve("@getpaseo/client");',
          "}",
          'export const dir = path.dirname("x");',
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("reports internal Paseo SDK imports across source and repo-wide consumer files", () => {
    const source = fixture(
      {
        "server/paseo/schedule-session.ts": 'import type { X } from "@getpaseo/client/internal";\n',
        "server/paseo/probe.jsx": 'import { x } from "@getpaseo/client/internal";\n',
        "server/paseo/probe.mts": 'import { x } from "@getpaseo/client/internal";\n',
        "server/paseo/exports.ts": [
          'export { Client } from "@getpaseo/client/internal/daemon-client";',
          'export type { Config } from "@getpaseo/client/internal/daemon-client";',
          'export * from "@getpaseo/client/internal/daemon-client";',
          'declare module "legacy" { export type { Config } from "@getpaseo/client/internal/daemon-client"; }',
        ].join("\n"),
        "server/paseo/wrapped.ts": [
          'export const a = await import(("@getpaseo/client/internal" as const));',
          'export const b = await import("@getpaseo/client/internal" satisfies string);',
          'export const c = await import(("@getpaseo/client/internal" as unknown as string));',
          'export const d = await import("@getpaseo/client/internal"!);',
        ].join("\n") + "\n",
        "server/paseo/load.ts": 'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const sdk = load("@getpaseo/client/internal");\n',
        "server/paseo/direct.ts": 'export const sdk = require("@getpaseo/client/internal");\n',
        "server/paseo/default.ts": [
          'import { default as mod } from "node:module";',
          'const load = mod.createRequire(import.meta.url);',
          'export const sdk = load("@getpaseo/client/internal/daemon-client");',
        ].join("\n"),
        "server/paseo/heritage.ts": [
          'class Derived extends (await import("@getpaseo/client/internal/daemon-client")).DaemonClient {}',
          'interface Config extends Base<import("@getpaseo/client/internal/daemon-client").Config> {}',
        ].join("\n"),
        "server/paseo/decorators.ts": [
          'class Probe {',
          '  @register(import("@getpaseo/client/internal/daemon-client"))',
          '  run() {}',
          '}',
        ].join("\n"),
        "server/leak.ts": [
          "const locate = import.meta.resolve;",
          'export const a = locate("@getpaseo/client/internal");',
          'import { createRequire } from "node:module";',
          "const req = createRequire(import.meta.url);",
          "const find = req.resolve;",
          'export const b = find("@getpaseo/client/internal");',
          'export const c = req.resolve("@getpaseo/client/internal");',
          'export const d = import.meta.resolve("@getpaseo/client/internal");',
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const sourceRun = run(source.root, source.baselinePath);
    expect(sourceRun.status).toBe(1);
    const sourceLocations = [
      "server/paseo/schedule-session.ts:1",
      "server/paseo/probe.jsx:1",
      "server/paseo/probe.mts:1",
      "server/paseo/exports.ts:1",
      "server/paseo/exports.ts:2",
      "server/paseo/exports.ts:3",
      "server/paseo/exports.ts:4",
      "server/paseo/wrapped.ts:1",
      "server/paseo/wrapped.ts:2",
      "server/paseo/wrapped.ts:3",
      "server/paseo/wrapped.ts:4",
      "server/paseo/load.ts:3",
      "server/paseo/direct.ts:1",
      "server/paseo/default.ts:3",
      "server/paseo/heritage.ts:1",
      "server/paseo/heritage.ts:2",
      "server/paseo/decorators.ts:2",
      "server/leak.ts:2",
      "server/leak.ts:6",
      "server/leak.ts:7",
      "server/leak.ts:8",
    ];
    for (const location of sourceLocations) {
      expect(sourceRun.stderr).toContain(`paseo-sdk: ${location} 引用 @getpaseo/client/internal`);
    }
    expect(sourceRun.stderr).toContain("@getpaseo/client/internal");

    const diff = fixture(
      {
        "scripts/probe.cjs": [
          "const locate = require.resolve;",
          'module.exports = locate("@getpaseo/client/internal");',
          "const { resolve } = require;",
          'module.exports.other = resolve("@getpaseo/client/internal");',
          'module.exports.direct = require.resolve("@getpaseo/client/internal");',
        ].join("\n") + "\n",
        "scripts/build-cli.mjs": 'import sdk from "@getpaseo/client/internal";\n',
        "scripts/probe.cts": 'export const sdk = await import("@getpaseo/client/internal");\n',
        "tests/paseo-probe.test.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "tests/fixtures/paseo-probe.test.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "tests/fixtures/helper.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "tests/fixtures/data/paseo-probe.test.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "tests/fixtures/dist/helper.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "tests/fixtures/coverage/probe.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "server/data/probe.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "eslint.config.js": 'import sdk from "@getpaseo/client/internal";\n',
      },
      baseline(),
    );
    const diffRun = run(diff.root, diff.baselinePath);
    expect(diffRun.status).toBe(1);
    const diffLocations = [
      "scripts/probe.cjs:2",
      "scripts/probe.cjs:4",
      "scripts/probe.cjs:5",
      "scripts/build-cli.mjs:1",
      "scripts/probe.cts:1",
      "tests/paseo-probe.test.ts:1",
      "tests/fixtures/paseo-probe.test.ts:1",
      "tests/fixtures/helper.ts:1",
      "tests/fixtures/data/paseo-probe.test.ts:1",
      "tests/fixtures/dist/helper.ts:1",
      "tests/fixtures/coverage/probe.ts:1",
      "server/data/probe.ts:1",
      "eslint.config.js:1",
    ];
    for (const location of diffLocations) {
      expect(diffRun.stderr).toContain(`paseo-sdk: ${location}`);
    }
  }, 20_000);

  it("allows the public SDK, official adapter, shadowed names, strings, JSON, snapshots, and excluded dirs", () => {
    const tree = fixture(
      {
        "server/paseo/official.ts":
          'import { x } from "@getpaseo/client/internal";\nimport { y } from "@getpaseo/client/internal/sub";\n',
        "server/paseo/public.ts": 'import { x } from "@getpaseo/client";\n',
        "server/sdk.ts":
          'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport const v = req("@getpaseo/client");\n',
        "server/node-require.ts":
          'import { createRequire } from "node:module";\nconst nodeRequire = createRequire(import.meta.url);\nexport const api = nodeRequire("tsx/cjs/api");\n',
        "server/notes.ts": '// import "@getpaseo/client/internal"\nexport const s = "@getpaseo/client/internal";\n',
        "server/locate.ts": 'function locate(p: string) { return p; }\nexport const a = locate("@getpaseo/client/internal");\nconst helper = { resolve: (p: string) => p };\nexport const b = helper.resolve("@getpaseo/client/internal");\n',
        "server/run.ts": 'export function run(require: (id: string) => string) { return require("@getpaseo/client/internal"); }\n',
        "server/dynamic.ts": "export function load(name: string) { return require(name); }\n",
        "server/hoisted.ts":
          'export function run() {\n  return require("@getpaseo/client/internal");\n  var require = (id: string) => id;\n}\n',
        "server/locate-node.ts":
          'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst locate = req.resolve;\nexport const p = locate("node:path");\n',
        "dist/hidden.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "data/hidden.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "coverage/hidden.ts": 'import { x } from "@getpaseo/client/internal";\n',
        "node_modules/pkg/index.js": 'import { x } from "@getpaseo/client/internal";\n',
        "server/pkg/file.snap": 'import { x } from "@getpaseo/client/internal";\n',
        "server/pkg/data.json": '{"dep":"@getpaseo/client/internal"}\n',
      },
      baseline(),
    );
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  }, 20_000);

  it("blocks new validation helper copies in function and arrow forms and keeps duplicateHelpers body hashes", () => {
    const newHelpers = ["optionalRequiredText", "optionalNextAction", "artifactHref"];
    for (const name of newHelpers) {
      const copy = fixture({ "server/dup.ts": `export const ${name} = () => 1;\n` }, baseline());
      const copyRun = run(copy.root, copy.baselinePath);
      expect(copyRun.status).toBe(1);
      expect(copyRun.stderr).toContain("helper: server/dup.ts:1");
      expect(copyRun.stderr).toContain(`本地校验原语 ${name}`);
    }

    const nested = fixture(
      {
        "server/events/local.ts": [
          "export function run() {",
          "  function text() {",
          '    return "x";',
          "  }",
          "  return text();",
          "}",
        ].join("\n") + "\n",
      },
      baseline(),
    );
    const nestedRun = run(nested.root, nested.baselinePath);
    expect(nestedRun.status).toBe(0);
    expect(nestedRun.stderr).toBe("");

    const metricsTree = fixture(
      { "server/http/validate.ts": "export function text() { return 1; }\n" },
      baseline(),
    );
    const metrics = readMetrics(metricsTree.root);
    expect(Object.hasOwn(metrics, "duplicateHelpers")).toBe(true);
    const duplicateHelpers = metrics.duplicateHelpers as Record<
      string,
      Array<{ file: string; line: number; bodySha256: string }>
    >;
    expect(duplicateHelpers.text).toContainEqual({
      file: "server/http/validate.ts",
      line: 1,
      bodySha256: createHash("sha256").update("{ return 1; }").digest("hex"),
    });
  }, 20_000);

  it("keeps eslint aligned on triple-slash lib references", async () => {
    const eslint = new ESLint();
    const ruleId = "@typescript-eslint/triple-slash-reference";
    for (const file of ["server/__arch_probe__.ts", "tests/__arch_probe__.ts"]) {
      const [result] = await eslint.lintText('/// <reference lib="es2024.promise" />\nexport {};\n', {
        filePath: path.join(repoRoot, file),
      });
      expect(result.messages.some((message) => message.ruleId === ruleId)).toBe(true);
    }
    for (const reference of ['types="vite/client"', 'types="node"']) {
      const [result] = await eslint.lintText(`/// <reference ${reference} />\nexport {};\n`, {
        filePath: path.join(repoRoot, "server", "__arch_probe__.ts"),
      });
      expect(result.messages.some((message) => message.ruleId === ruleId)).toBe(false);
    }
  }, 20_000);

  it("reports multiline export-star and import specifier lines and ignores comments and strings", () => {
    const multiline = fixture(
      {
        "shared/types.ts": [
          "export *",
          "  from",
          '  "../server/app.js";',
          "const lazy = await import(",
          '  "../server/app.js",',
          ");",
        ].join("\n") + "\n",
        "server/app.ts": "export {};\n",
      },
      baseline(),
    );
    const multilineRun = run(multiline.root, multiline.baselinePath);
    expect(multilineRun.status).toBe(1);
    expect(multilineRun.stderr).toContain(
      "layer: shared/types.ts:3 引用 ../server/app.js（server/app.ts），shared 只能依赖 shared",
    );
    expect(multilineRun.stderr).toContain(
      "layer: shared/types.ts:5 引用 ../server/app.js（server/app.ts），shared 只能依赖 shared",
    );

    const quiet = fixture(
      {
        "shared/notes.ts": [
          '// import "../server/app.js";',
          '/* export * from "../server/app.js"; */',
          'export const a = \'import "../server/app.js"\';',
          'export const b = `require("../server/app.js")`;',
        ].join("\n") + "\n",
        "server/app.ts": "export {};\n",
      },
      baseline(),
    );
    const quietRun = run(quiet.root, quiet.baselinePath);
    expect(quietRun.status).toBe(0);
    expect(quietRun.stderr).toBe("");
  });

  describe("store and domain dependency boundaries", () => {
    const store = "server/store/probe.ts";
    const migration = "server/store/migrations/probe.ts";
    const domain = "server/domain/probe.ts";

    it.each([
      [store, "../domain/probe.js", 'import "../domain/probe.js";', 1],
      [migration, "../../domain/probe.js", 'import type { Probe } from "../../domain/probe.js";', 1],
      [store, "../domain/probe.js", 'export { probe } from "../domain/probe.js";', 1],
      [migration, "../../domain/probe.js", 'export * from "../../domain/probe.js";', 1],
      [store, "../domain/probe.js", 'await import("../domain/probe.js");', 1],
      [migration, "../../domain/probe.js", 'require("../../domain/probe.js");', 1],
      [store, "../domain/probe.js", 'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("../domain/probe.js");', 2],
      [migration, "@shared/../server/domain/probe.js", 'import "@shared/../server/domain/probe.js";', 1],
    ] as const)("rejects store-to-domain %s: %s via %s", (from, specifier, source, line) => {
      const metrics = rejectCrossEdge("storeToDomain", { from, to: domain, specifier, line }, source);
      expect(metrics).toHaveProperty("edges.storeToUpper", []);
    });

    it.each([
      "observability/server.ts", "observability/runtime.ts", "observability/registry.ts", "crypto-extra.ts",
      "admin-audit.ts", "template-deletion.ts", "app.ts", "open.ts", "api/human/templates.ts", "paseo/official.ts",
    ])("rejects store access to non-leaf server/%s independently", (target) => {
      const specifier = `../${target.slice(0, -3)}.js`;
      const metrics = rejectCrossEdge("storeToUpper", { from: store, to: `server/${target}`, specifier, line: 1 }, `import "${specifier}";`);
      expect(metrics).toHaveProperty("edges.storeToDomain", []);
      expect(Object.keys(metrics).sort()).toEqual([
        "cjk", "cycles", "duplicateHelpers", "edges", "errors", "limitations", "processEnv", "scope",
        "source", "tests", "unresolvedRelativeImports", "zeroReferenceExports",
      ]);
    });

    it.each([
      ['import Database from "better-sqlite3";', 1, "better-sqlite3"],
      ['import type Database from "better-sqlite3";', 1, "better-sqlite3"],
      ['export type { Database } from "better-sqlite3";', 1, "better-sqlite3"],
      ['export * from "better-sqlite3";', 1, "better-sqlite3"],
      ['export type Db = import("better-sqlite3").Database;', 1, "better-sqlite3"],
      ['await import("better-sqlite3/sub");', 1, "better-sqlite3/sub"],
      ['require("better-sqlite3");', 1, "better-sqlite3"],
      ['import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("better-sqlite3");', 2, "better-sqlite3"],
      ['import.meta.resolve("better-sqlite3/sub");', 1, "better-sqlite3/sub"],
    ] as const)("rejects domain SQLite: %s", (source, line, specifier) => {
      const tree = fixture({ [domain]: `${source}\n` }, baseline());
      const gate = run(tree.root, tree.baselinePath);
      expect(gate.status, gate.stderr).toBe(1);
      expect(gate.stderr).toContain(`domain-sqlite: ${domain}:${line} 引用 ${specifier}，`);
    });

    it.each([["store-dynamic", store], ["domain-dynamic", domain]])("rejects each %s computed loader", (prefix, file) => {
      const tree = fixture({ [file]: [
        'import { createRequire } from "node:module";',
        'const target = "./source.js";',
        'await import(target);',
        'await import(`./${target}.js`);',
        'require(target);',
        'createRequire(import.meta.url)(target);',
        'import.meta.resolve(target);',
        '',
      ].join("\n") }, baseline());
      const gate = run(tree.root, tree.baselinePath);
      expect(gate.status, gate.stderr).toBe(1);
      for (const line of [3, 4, 5, 6, 7]) expect(gate.stderr).toContain(`${prefix}: ${file}:${line} `);
    });

    it("allows exact store leaves, static migration loaders, and non-domain SQLite", () => {
      const leaves = ["crypto", "errors", "redact", "observability/index", "observability/logging"];
      const tree = fixture({
        [store]: [
          ...leaves.map((leaf) => `import "../${leaf}.js";`),
          'import "./sibling.js";',
          'import "@shared/probe.js";',
          'import type Database from "better-sqlite3";',
          'import "node:fs";',
          '',
        ].join("\n"),
        ...Object.fromEntries(leaves.map((leaf) => [`server/${leaf}.ts`, "export {};\n"])),
        "shared/probe.ts": "export {};\n",
        "server/store/sibling.ts": "export {};\n",
        "server/store/migrations/index.ts": 'import { createRequire } from "node:module";\nconst nodeRequire = createRequire(import.meta.url);\nnodeRequire("tsx/cjs/api");\n',
        [domain]: [
          'import "../store/sibling.js";',
          '// import Database from "better-sqlite3";',
          'export const name = "better-sqlite3";',
          'export const local = (require) => require(name);',
          '',
        ].join("\n"),
        "server/site-instance.ts": 'import Database from "better-sqlite3";\n',
        "server/dynamic.ts": 'const path = "./site-instance.js";\nawait import(path);\n',
      }, baseline());
      const gate = run(tree.root, tree.baselinePath);
      expect(gate.status, gate.stderr).toBe(0);
      expect(gate.stderr).toBe("");
      expect(readMetrics(tree.root)).toHaveProperty("edges.storeToUpper", []);
    });

    function rejectCrossEdge(
      key: "storeToDomain" | "storeToUpper",
      edge: { from: string; to: string; specifier: string; line: number },
      source: string,
    ) {
      const { from, to, specifier, line } = edge;
      const tree = fixture({ [from]: `${source}\n`, [to]: "export {};\n" }, baseline());
      const gate = run(tree.root, tree.baselinePath);
      expect(gate.status, gate.stderr).toBe(1);
      expect(gate.stderr).toContain(`cross:${key}: ${from} -> ${to} 出现 1 次，只允许 0 次（${from}:${line} 引用 ${specifier}）`);
      const metrics = readMetrics(tree.root);
      expect(metrics).toHaveProperty(`edges.${key}`, [edge]);
      return metrics;
    }
  });

  it("checks JSX cycles, MTS layer edges, and normalized project aliases", () => {
    const tree = fixture({
      "client/src/app.tsx": 'import "./probe";\n',
      "client/src/probe.jsx": 'import "./app";\nimport "@/../../server/app";\n',
      "shared/a.ts": 'import "@shared/../server/app.js";\n',
      "shared/types.cjs": 'class Derived extends require("../server/app.js").App {}\n',
      "server/app.ts": "export {};\n",
      "server/domain/probe.mts": 'import "../paseo/bridge.js";\n',
      "server/paseo/bridge.ts": "export {};\n",
    }, baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cycle: [client/src/app.tsx, client/src/probe.jsx]");
    expect(result.stderr).toContain("layer: client/src/probe.jsx:2 引用 @/../../server/app（server/app.ts），client 只能依赖 client 或 shared");
    expect(result.stderr).toContain("layer: shared/a.ts:1 引用 @shared/../server/app.js（server/app.ts），shared 只能依赖 shared");
    expect(result.stderr).toContain("layer: shared/types.cjs:1 引用 ../server/app.js（server/app.ts），shared 只能依赖 shared");
    expect(result.stderr).toContain("cross:domainToPaseo: server/domain/probe.mts -> server/paseo/bridge.ts 出现 1 次，只允许 0 次（server/domain/probe.mts:1");
  });

  it("keeps eslint aligned on server process.env reads", async () => {
    const eslint = new ESLint();
    const [leak] = await eslint.lintText("export const leaked = process.env.FOLIO_TOKEN;\n", {
      filePath: path.join(repoRoot, "server", "__arch_probe__.ts"),
    });
    expect(leak.messages.some((message) => message.ruleId === "no-restricted-properties")).toBe(true);

    for (const allowed of ["config.ts", "windows-native.ts"]) {
      const [result] = await eslint.lintText("export const value = process.env.FOLIO_HOME;\n", {
        filePath: path.join(repoRoot, "server", allowed),
      });
      expect(result.messages.some((message) => message.ruleId === "no-restricted-properties")).toBe(false);
    }
  }, 20_000);

  it("stays quiet when the module is imported", () => {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "import './scripts/check-arch.mjs'"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});

describe("agent route policy architecture gates", () => {
  const APP_FILE = "server/app.ts";
  const ERRORS_FILE = "server/errors.ts";
  const PERMISSIONS_FILE = "server/api/agent/permissions.ts";
  const REST_FILE = "server/api/agent/rest.ts";
  const ATTACH_FILE = "server/api/agent/attach-routes.ts";
  const INSIGHTS_FILE = "server/api/agent/insights.ts";
  const SHARED_EVENTS_FILE = "server/api/shared/events.ts";
  const SHARED_MODEL_SWITCH_FILE = "server/api/shared/model-switch.ts";
  const HUMAN_EVENTS_FILE = "server/api/human/events.ts";
  const HUMAN_MODEL_SWITCH_FILE = "server/api/human/model-switch.ts";

  const appSource = `import { mountAgentApi } from "./api/agent/rest.js";

export function createApp(app: unknown, opts: unknown): void {
  mountAgentApi(app, opts);
}
`;

  const errorsSource = `export function httpError(..._args: unknown[]): Error {
  return new Error("http");
}
`;

  const TOKEN_POLICY_LINE = `  "GET /api/agent/v1/token": { client: { kind: "self_introspect" }, run: { kind: "allow" } },\n`;
  const POLICY_TABLE_END = `};\n\nexport function assertAgentRouteAuthorized`;

  const permissionsSource = `import { httpError } from "../../errors.js";

export const AGENT_ROUTE_POLICIES: Record<string, unknown> = {
${TOKEN_POLICY_LINE}  "POST /api/agent/v1/tasks/:id/attach-session": { client: { kind: "all", permissions: ["workflow:write"] }, run: { kind: "allow" } },
  "GET /api/agent/v1/insights": { client: { kind: "all", permissions: ["tasks:read"] }, run: { kind: "deny", code: "forbidden", errorKey: "agent.admin_only" } },
  "GET /api/agent/v1/events": { client: { kind: "all", permissions: ["events:read"] }, run: { kind: "allow" } },
  "POST /api/agent/v1/events/dry-run": { client: { kind: "all", permissions: ["events:read"] }, run: { kind: "deny", code: "forbidden", errorKey: "event.stage_token_dry_run" } },
  "GET /api/agent/v1/model-switch/config": { client: { kind: "all", permissions: ["config:read"] }, run: { kind: "deny", code: "admin_required", errorKey: "agent.admin_only" } },
  "POST /api/agent/v1/model-switch/test": { client: { kind: "all", permissions: ["config:read"] }, run: { kind: "deny", code: "admin_required", errorKey: "agent.admin_only" } },
};

export function assertAgentRouteAuthorized(actor: unknown, method: string, matchedPath: string): void {
  const key = \`\${method.toUpperCase()} \${matchedPath}\`;
  const policy = AGENT_ROUTE_POLICIES[key];
  if (!policy) {
    if (actor.kind === "run") throw httpError(403, "forbidden", "agent.admin_only");
    throw httpError(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "admin" });
  }
  if (actor.kind === "run") {
    if (policy.run.kind === "deny") throw httpError(403, policy.run.code, policy.run.errorKey);
    return;
  }
  if (policy.client.kind === "all") return;
}

export function authenticateClientToken(_store: unknown, _raw: string): unknown {
  return { kind: "agent" };
}
`;

  const REST_405_BLOCK = `    if (c.req.method === "GET" && c.req.path === "/api/agent/v1/mcp") {
      c.header("Allow", "POST");
      return c.body(null, 405);
    }
`;

  const REST_AUTH_HEADER_BLOCK = `    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\\s+(.+)$/i.exec(header);
    if (!match?.[1]) throw httpError(401, "agent_auth", "agent.auth_required");
`;

  const ENDPOINT_PREDICATE = `route.path.startsWith("/api/agent/") && !(route.method === "ALL" && route.path === "/api/agent/v1/*")`;
  const RUN_POLICY_LINE = `      if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);\n`;
  const CLIENT_POLICY_LINE = `\n    if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);\n`;
  const CLIENT_BLOCK = `    const actor = authenticateClientToken(opts.store, raw);
    if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
`;
  const REST_TAIL = `  mountModelSwitchRoutes(app, "/api/agent/v1/model-switch", opts, () => undefined);
}
`;

  const restSource = `import { httpError } from "../../errors.js";
import { assertAgentRouteAuthorized, authenticateClientToken } from "./permissions.js";
import { mountAgentAttachRoutes } from "./attach-routes.js";
import { mountAgentInsightsRoutes } from "./insights.js";
import { mountEventRoutes } from "../shared/events.js";
import { mountModelSwitchRoutes } from "../shared/model-switch.js";

export function mountAgentApi(app: unknown, opts: unknown): void {
  app.use("/api/agent/v1/*", async (c, next) => {
${REST_405_BLOCK}${REST_AUTH_HEADER_BLOCK}    const raw = match[1].trim();
    const endpoint = matchedRoutes(c).find((route) => ${ENDPOINT_PREDICATE});
    const endpointMethod = endpoint?.method === "ALL" ? c.req.method : (endpoint?.method ?? c.req.method);
    if (raw.startsWith("folio_run_")) {
      const run = opts.store.auth.findRunTokenByHash(hashToken(raw));
      if (!run) throw httpError(401, "agent_auth", "agent.token_invalid");
      assertStageRunCurrent(opts.store, run.task_id, run.stage_run_id, run.id);
      const actor = { kind: "run" };
      if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
      c.set("folioActor", actor);
      await next();
      return;
    }
${CLIENT_BLOCK}    c.set("folioActor", actor);
    await next();
  });

  app.get("/api/agent/v1/token", (c) => c.json({ ok: true }));
  mountAgentAttachRoutes(app, opts);
  mountAgentInsightsRoutes(app, opts);
  mountEventRoutes(app, "/api/agent/v1", opts, () => {}, false);
${REST_TAIL}`;

  const attachSource = `import { httpError } from "../../errors.js";

export function mountAgentAttachRoutes(app: unknown, _opts: unknown): void {
  app.post("/api/agent/v1/tasks/:id/attach-session", async (c: unknown) => {
    const actor = c.get("folioActor");
    if (actor.kind !== "agent") throw httpError(403, "admin_required", "agent.admin_only");
    return c.json({});
  });
}
`;

  const insightsSource = `import { httpError } from "../../errors.js";

export function mountAgentInsightsRoutes(app: unknown, _opts: unknown): void {
  app.get("/api/agent/v1/insights", (c: unknown) => {
    const actor = c.get("folioActor");
    if (actor.kind !== "agent") throw httpError(403, "forbidden", "agent.admin_only");
    return c.json({});
  });
}
`;

  const sharedEventsSource = `export function mountEventRoutes(app: unknown, prefix: string, _opts: unknown, gate: unknown, _echoSecret: boolean): void {
  app.get(\`\${prefix}/events\`, (c: unknown) => {
    gate(c);
    return c.json({});
  });
  app.post(\`\${prefix}/events/dry-run\`, (c: unknown) => {
    gate(c);
    return c.json({});
  });
}
`;

  const sharedModelSwitchSource = `export function mountModelSwitchRoutes(app: unknown, base: string, _opts: unknown, actor: unknown): void {
  app.get(\`\${base}/config\`, (c: unknown) => {
    actor(c);
    return c.json({});
  });
  app.post(\`\${base}/test\`, (c: unknown) => {
    actor(c);
    return c.json({});
  });
}
`;

  const humanEventsSource = `import { mountEventRoutes } from "../shared/events.js";

export function mountHumanEventApi(app: unknown, opts: unknown): void {
  mountEventRoutes(app, "/api", opts, () => {}, true);
}
`;

  const humanModelSwitchSource = `import { mountModelSwitchRoutes } from "../shared/model-switch.js";

export function mountHumanModelSwitchApi(app: unknown, opts: unknown): void {
  mountModelSwitchRoutes(app, "/api/model-switch", opts, () => undefined);
}
`;

  function agentBaseFiles(): Record<string, string> {
    return {
      [APP_FILE]: appSource,
      [ERRORS_FILE]: errorsSource,
      [PERMISSIONS_FILE]: permissionsSource,
      [REST_FILE]: restSource,
      [ATTACH_FILE]: attachSource,
      [INSIGHTS_FILE]: insightsSource,
      [SHARED_EVENTS_FILE]: sharedEventsSource,
      [SHARED_MODEL_SWITCH_FILE]: sharedModelSwitchSource,
      [HUMAN_EVENTS_FILE]: humanEventsSource,
      [HUMAN_MODEL_SWITCH_FILE]: humanModelSwitchSource,
    };
  }

  function edit(files: Record<string, string>, file: string, find: string, replacement: string): Record<string, string> {
    const source = files[file];
    if (source === undefined) throw new Error(`edit fixture: 缺少 ${file}`);
    const index = source.indexOf(find);
    if (index === -1) throw new Error(`edit fixture: ${file} 找不到 ${find}`);
    return { ...files, [file]: source.slice(0, index) + replacement + source.slice(index + find.length) };
  }

  function append(files: Record<string, string>, file: string, addition: string): Record<string, string> {
    return { ...files, [file]: `${files[file] ?? ""}${addition}` };
  }

  function insertIntoMountApi(files: Record<string, string>, lines: string): Record<string, string> {
    return edit(files, REST_FILE, REST_TAIL, `${lines}\n${REST_TAIL}`);
  }

  function insertPolicyLines(files: Record<string, string>, lines: string): Record<string, string> {
    return edit(files, PERMISSIONS_FILE, POLICY_TABLE_END, `${lines}\n${POLICY_TABLE_END}`);
  }

  it("accepts the frozen agent route shape and ignores human prefixes", () => {
    const tree = fixture(agentBaseFiles(), baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  const policyFaults: Array<{ name: string; files: () => Record<string, string>; expectText: string }> = [
    {
      name: "app.ts 缺调 mountAgentApi",
      files: () => edit(agentBaseFiles(), APP_FILE, "  mountAgentApi(app, opts);\n", ""),
      expectText: "未调用 mountAgentApi",
    },
    {
      name: "app.ts 仅在未调用函数中挂载 Agent API",
      files: () => edit(agentBaseFiles(), APP_FILE, "  mountAgentApi(app, opts);\n", "  const deferred = () => mountAgentApi(app, opts);\n"),
      expectText: "未调用 mountAgentApi",
    },
    {
      name: "app.ts 导入了同名但非权威的挂载器",
      files: () => edit({ ...agentBaseFiles(), "server/wrong-mount.ts": "export function mountAgentApi() {}\n" }, APP_FILE, "./api/agent/rest.js", "./wrong-mount.js"),
      expectText: "缺少导入 mountAgentApi",
    },
    {
      name: "已挂载缺行",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, ""),
      expectText: "已挂载缺行 GET /api/agent/v1/token",
    },
    {
      name: "策略孤立键",
      files: () => insertPolicyLines(agentBaseFiles(), `  "GET /api/agent/v1/orphan": { client: { kind: "self_introspect" }, run: { kind: "allow" } },`),
      expectText: "策略孤立键 GET /api/agent/v1/orphan",
    },
    {
      name: "缺 client",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, `  "GET /api/agent/v1/token": { run: { kind: "allow" } },\n`),
      expectText: "策略条目缺 client",
    },
    {
      name: "缺 run",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, `  "GET /api/agent/v1/token": { client: { kind: "self_introspect" } },\n`),
      expectText: "策略条目缺 run",
    },
    {
      name: "条目非对象字面量",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, `  "GET /api/agent/v1/token": tokenPolicy,\n`),
      expectText: "策略条目非对象字面量",
    },
    {
      name: "条目含 spread",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, `  "GET /api/agent/v1/token": { ...basePolicy, client: { kind: "self_introspect" }, run: { kind: "allow" } },\n`),
      expectText: "策略条目含 spread",
    },
    {
      name: "重复策略键",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, TOKEN_POLICY_LINE, `${TOKEN_POLICY_LINE}${TOKEN_POLICY_LINE}`),
      expectText: "重复策略键",
    },
    {
      name: "重复挂载",
      files: () => edit(agentBaseFiles(), REST_FILE, "  mountAgentInsightsRoutes(app, opts);\n", "  mountAgentInsightsRoutes(app, opts);\n  mountAgentInsightsRoutes(app, opts);\n"),
      expectText: "重复挂载",
    },
    {
      name: "动态路径",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.get(unknownPath, (c) => c.json({}));`),
      expectText: "动态路径",
    },
    {
      name: "展开含 * 业务路由",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.get("/api/agent/v1/tools/*", (c) => c.json({}));`),
      expectText: "展开含 * 业务路由",
    },
    {
      name: "策略表计算键",
      files: () => insertPolicyLines(agentBaseFiles(), `  ["GET /api/agent/v1/orphan"]: { client: { kind: "self_introspect" }, run: { kind: "allow" } },`),
      expectText: "策略表计算键",
    },
    {
      name: "策略表 spread",
      files: () => insertPolicyLines(agentBaseFiles(), `  ...extraPolicies,`),
      expectText: "策略表 spread",
    },
    {
      name: "app.all",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.all("/api/agent/v1/token", (c) => c.json({}));`),
      expectText: "不受支持注册 app.all",
    },
    {
      name: "app.route",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.route("/api/agent/v1/token");`),
      expectText: "不受支持注册 app.route",
    },
    {
      name: "app.on",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.on("GET", "/api/agent/v1/token", () => {});`),
      expectText: "不受支持注册 app.on",
    },
    {
      name: "app.mount",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.mount("/api/agent/v1/token", () => {});`),
      expectText: "不受支持注册 app.mount",
    },
    {
      name: "非首位/额外 app.use",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.use("/api/agent/v1/extra", (c, next) => next());`),
      expectText: "额外 app.use",
    },
    {
      name: "未解析子挂载",
      files: () => insertIntoMountApi(agentBaseFiles(), `  mountAgentMissing(app, opts);`),
      expectText: "未解析子挂载 mountAgentMissing",
    },
    {
      name: "挂载闭包内不支持在嵌套回调中注册",
      files: () => insertIntoMountApi(agentBaseFiles(), `  (() => { app.get("/api/agent/v1/nested", (c) => c.json({})); })();`),
      expectText: "不受支持的嵌套路由注册",
    },
    {
      name: "挂载闭包内不支持动态方法",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app[method]("/api/agent/v1/extra", (c) => c.json({}));`),
      expectText: "不受支持注册 app.[computed]",
    },
  ];

  const authFaults: Array<{ name: string; files: () => Record<string, string>; expectText: string }> = [
    {
      name: "中间件非首位",
      files: () => edit(agentBaseFiles(), REST_FILE, `  app.use("/api/agent/v1/*", async (c, next) => {\n`, `  const pre = 1;\n  app.use("/api/agent/v1/*", async (c, next) => {\n`),
      expectText: "第 0 条语句",
    },
    {
      name: "缺 GET /mcp 405",
      files: () => edit(agentBaseFiles(), REST_FILE, REST_405_BLOCK, ""),
      expectText: "缺少 GET /mcp 405",
    },
    {
      name: "GET /mcp 405 在认证后",
      files: () => edit(agentBaseFiles(), REST_FILE, `${REST_405_BLOCK}${REST_AUTH_HEADER_BLOCK}`, `${REST_AUTH_HEADER_BLOCK}${REST_405_BLOCK}`),
      expectText: "405 必须在认证之前",
    },
    {
      name: "endpoint 退回 .includes(\"*\")",
      files: () => edit(agentBaseFiles(), REST_FILE, ENDPOINT_PREDICATE, `route.path.startsWith("/api/agent/") && !route.path.includes("*")`),
      expectText: "endpoint 禁止 .includes",
    },
    {
      name: "endpoint 排除了额外的业务路由",
      files: () => edit(agentBaseFiles(), REST_FILE, ENDPOINT_PREDICATE, `${ENDPOINT_PREDICATE} && route.method !== "GET"`),
      expectText: "endpoint 必须只排除 ALL /api/agent/v1/*",
    },
    {
      name: "run 跳策略",
      files: () => edit(agentBaseFiles(), REST_FILE, RUN_POLICY_LINE, ""),
      expectText: "folio_run_ 分支缺少 assertAgentRouteAuthorized",
    },
    {
      name: "run 策略只在未调用函数中检查",
      files: () => edit(agentBaseFiles(), REST_FILE, RUN_POLICY_LINE, `      const authorizeLater = () => {\n${RUN_POLICY_LINE}      };\n`),
      expectText: "folio_run_ 分支缺少 assertAgentRouteAuthorized",
    },
    {
      name: "run 顺序倒置",
      files: () => edit(agentBaseFiles(), REST_FILE, `      assertStageRunCurrent(opts.store, run.task_id, run.stage_run_id, run.id);
      const actor = { kind: "run" };
      if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
`, `      const actor = { kind: "run" };
      if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
      assertStageRunCurrent(opts.store, run.task_id, run.stage_run_id, run.id);
`),
      expectText: "folio_run_ 分支顺序必须",
    },
    {
      name: "run 去 if(endpoint)",
      files: () => edit(agentBaseFiles(), REST_FILE, RUN_POLICY_LINE, `      assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);\n`),
      expectText: "folio_run_ 分支 assertAgentRouteAuthorized 必须位于 if (endpoint) 内",
    },
    {
      name: "run 缺提前 return",
      files: () => edit(agentBaseFiles(), REST_FILE, `      c.set("folioActor", actor);
      await next();
      return;
    }
    const actor = authenticateClientToken`, `      c.set("folioActor", actor);
      await next();
    }
    const actor = authenticateClientToken`),
      expectText: "folio_run_ 分支缺少提前 return",
    },
    {
      name: "拒绝独立的旧 watch 认证出口",
      files: () => edit(agentBaseFiles(), REST_FILE, CLIENT_BLOCK, `    const watchActor = authenticateSessionWatchBearer(opts.sessionWatches, raw, endpointMethod, endpoint?.path);
    if (watchActor) { c.set("folioWatchActor", watchActor); await next(); return; }
${CLIENT_BLOCK}`),
      expectText: "next() 只允许位于",
    },
    {
      name: "run 转发没有 await",
      files: () => edit(agentBaseFiles(), REST_FILE, "      await next();\n", "      next();\n"),
      expectText: "folio_run_ 分支缺少 await next()",
    },
    {
      name: "desk_ 跳策略",
      files: () => edit(agentBaseFiles(), REST_FILE, CLIENT_POLICY_LINE, "\n"),
      expectText: "desk_ 分支缺少 assertAgentRouteAuthorized",
    },
    {
      name: "desk_ 顺序倒置",
      files: () => edit(agentBaseFiles(), REST_FILE, CLIENT_BLOCK, `    if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
    const actor = authenticateClientToken(opts.store, raw);
`),
      expectText: "desk_ 分支顺序必须",
    },
    {
      name: "desk_ 去 if(endpoint)",
      files: () => edit(agentBaseFiles(), REST_FILE, CLIENT_POLICY_LINE, `\n    assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);\n`),
      expectText: "desk_ 分支 assertAgentRouteAuthorized 必须位于 if (endpoint) 内",
    },
    {
      name: "两分支外额外 next()",
      files: () => edit(agentBaseFiles(), REST_FILE, `    const endpointMethod = endpoint?.method === "ALL" ? c.req.method : (endpoint?.method ?? c.req.method);\n`, `    const endpointMethod = endpoint?.method === "ALL" ? c.req.method : (endpoint?.method ?? c.req.method);\n    await next();\n`),
      expectText: "next() 只允许位于",
    },
    {
      name: "mountAgentApi 内挂 /api/agent/v2",
      files: () => insertIntoMountApi(agentBaseFiles(), `  app.get("/api/agent/v2/extra", (c) => c.json({}));`),
      expectText: "必须在 /api/agent/v1/ 下",
    },
    {
      name: "直挂 /api/agent/ 绕过",
      files: () => ({ ...agentBaseFiles(), "server/leak.ts": `export function leak(app: unknown): void {\n  app.get("/api/agent/v1/leak", (c: unknown) => c.json({}));\n}\n` }),
      expectText: "直挂 /api/agent/ 路由必须归属 mountAgentApi 闭包",
    },
    {
      name: "闭包外使用 app.on 挂载 Agent 路由",
      files: () => ({ ...agentBaseFiles(), "server/leak.ts": `export function leak(app: unknown): void {\n  app.on("GET", "/api/agent/v1/leak", () => {});\n}\n` }),
      expectText: "直挂 /api/agent/ 路由必须归属 mountAgentApi 闭包",
    },
    {
      name: "共享前缀 /api/agent/ 绕过",
      files: () => ({ ...agentBaseFiles(), "server/leak.ts": `import { mountEventRoutes } from "./api/shared/events.js";\n\nexport function leak(app: unknown, opts: unknown): void {\n  mountEventRoutes(app, "/api/agent/v1", opts, () => {}, false);\n}\n` }),
      expectText: "mount* 传 /api/agent/ 前缀必须归属 mountAgentApi 闭包",
    },
    {
      name: "assertAgentRouteAuthorized 查表前短路 run",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, `  const key = \`\${method.toUpperCase()} \${matchedPath}\`;`, `  if (actor.kind === "run") return;\n  const key = \`\${method.toUpperCase()} \${matchedPath}\`;`),
      expectText: "查表前不得短路",
    },
    {
      name: "!policy 未对双身份 throw",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, `    if (actor.kind === "run") throw httpError(403, "forbidden", "agent.admin_only");\n`, ""),
      expectText: "双身份 throw",
    },
    {
      name: "!policy 在 client 拒绝前返回",
      files: () => edit(agentBaseFiles(), PERMISSIONS_FILE, `    throw httpError(403, "insufficient_permission",`, `    return;\n    throw httpError(403, "insufficient_permission",`),
      expectText: "双身份 throw",
    },
  ];

  const guardFaults: Array<{ name: string; files: () => Record<string, string>; expectText: string }> = [
    {
      name: "本地 requireAdmin 定义",
      files: () => append(agentBaseFiles(), INSIGHTS_FILE, `\nfunction requireAdmin(c: unknown): unknown { return c.get("folioActor"); }\n`),
      expectText: "禁止声明 requireAdmin",
    },
    {
      name: "requireAdmin 赋值",
      files: () => append(agentBaseFiles(), REST_FILE, `\nrequireAdmin = handler;\n`),
      expectText: "禁止赋值 requireAdmin",
    },
    {
      name: "requireAdmin 导出",
      files: () => append(agentBaseFiles(), PERMISSIONS_FILE, `\nexport { requireAdmin };\n`),
      expectText: "禁止导出 requireAdmin",
    },
    {
      name: "requireAdmin 转出",
      files: () => append(agentBaseFiles(), INSIGHTS_FILE, `\nexport { requireAdmin } from "./permissions.js";\n`),
      expectText: "禁止转出 requireAdmin",
    },
    {
      name: "导出别名为 requireAdmin",
      files: () => append(agentBaseFiles(), PERMISSIONS_FILE, `\nexport { authenticateClientToken as requireAdmin };\n`),
      expectText: "禁止导出 requireAdmin",
    },
    {
      name: "转出别名为 requireAdmin",
      files: () => append(agentBaseFiles(), INSIGHTS_FILE, `\nexport { authenticateClientToken as requireAdmin } from "./permissions.js";\n`),
      expectText: "禁止转出 requireAdmin",
    },
    {
      name: "导入 requireAdmin 并重命名",
      files: () => append(agentBaseFiles(), INSIGHTS_FILE, `\nimport { requireAdmin as assertClient } from "./permissions.js";\n`),
      expectText: "禁止导入 requireAdmin",
    },
    {
      name: "permissions.ts 外独立 helper 抛 agent.admin_only",
      files: () => append(agentBaseFiles(), INSIGHTS_FILE, `\nfunction assertAdmin(c: unknown): void { throw httpError(403, "forbidden", "agent.admin_only"); }\n`),
      expectText: "禁止独立 helper 抛 agent.admin_only",
    },
  ];

  const allFaults: Array<{ prefix: string; name: string; files: () => Record<string, string>; expectText: string }> = [
    ...policyFaults.map((fault) => ({ ...fault, prefix: "agent-policy:" })),
    ...authFaults.map((fault) => ({ ...fault, prefix: "agent-auth:" })),
    ...guardFaults.map((fault) => ({ ...fault, prefix: "agent-guard:" })),
  ];

  it.each(allFaults)("$prefix $name", ({ prefix, files, expectText }) => {
    const tree = fixture(files(), baseline());
    const result = run(tree.root, tree.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(prefix);
    expect(result.stderr).toContain(expectText);
    for (const other of ["agent-policy:", "agent-auth:", "agent-guard:"]) {
      if (other !== prefix) expect(result.stderr).not.toContain(other);
    }
  });
});

describe("read redaction architecture gates", () => {
  const leaf = "server/read-redact.ts";
  const presenter = "server/api/present.ts";
  const consumer = "server/api/human/reader.ts";
  const ref = 'from "../present.js"';
  const sources = "{ allValues(): string[]; knownSecrets(): string[]; refresh(): Promise<void> }";
  const leafType = 'import type { ReadRedactor as Redactor } from "../read-redact.js";';
  const presenters = ["Activity", "Association", "AttachSession", "Comment", "Dispatch", "StageRun"]
    .map((name) => `export function present${name}(row: string, redact: Redactor) { return redact.text(row); }`)
    .join("\n");
  const canonical = {
    [leaf]: "export type ReadRedactor = { text(value: string): string };",
    [presenter]: `${leafType}\n${presenters}`,
  };
  const rules = ["contract", "present-call", "duplicate-secrets", "boundary"];

  function check(files: Record<string, string>) {
    const tree = fixture(files, baseline());
    return run(tree.root, tree.baselinePath);
  }

  it("accepts aliases, direct namespace calls, shadowing, a single source and distinct observation times", () => {
    const result = check({
      ...canonical,
      [consumer]: `import { presentComment as comment } ${ref};
        import * as P ${ref};
        export const read = (row: string, redact: unknown) => [comment(row, redact), P.presentStageRun(row, redact)];
        export const shadow = (comment: (value: string) => string) => comment("local");
        export const storeSecrets = (s: ${sources}) => s.knownSecrets();
        export function unmerged(s: ${sources}) { const first = s.allValues(); const second = s.knownSecrets(); return { first, second }; }`,
      "server/domain/setup-history.ts": `export async function history(s: ${sources}) {
        const before = s.allValues(); await s.refresh(); return [...before, ...s.knownSecrets()];
      }
      export async function appendLater(s: ${sources}) {
        const before = s.allValues(); await s.refresh(); before.push(...s.knownSecrets()); return before;
      }`,
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it("accepts a namespace type from the canonical module", () => {
    const result = check({ ...canonical, [presenter]: `import type * as R from "../read-redact.js";\n${presenters.replaceAll(": Redactor", ": R.ReadRedactor")}` });
    expect(result.status, result.stderr).toBe(0);
  });

  const badContracts = [
    ["optional redactor", presenters.replace("redact: Redactor", "redact?: Redactor")],
    ["default redactor", presenters.replace("redact: Redactor", "redact: Redactor = {} as Redactor")],
    ["variadic redactor", presenters.replace("redact: Redactor", "...redact: Redactor[]")],
    ["wrong type", presenters.replace("redact: Redactor", "redact: unknown")],
    ["bodyless overload", `export function presentComment(row: string): string;\n${presenters}`],
    ["duplicate implementation", `${presenters}\nexport function presentComment(row: string, redact: Redactor) { return row; }`],
    ["not exported", presenters.replace("export function presentComment", "function presentComment")],
  ].map(([name, source]) => ({ name, rule: "contract", files: { ...canonical, [presenter]: `${leafType}\n${source}` } }));

  const badCalls = [
    ...["presentComment(row)", "rows.map(presentComment)", "presentComment.bind(null)", "presentComment.call(null, row, r)",
      "presentComment.apply(null, [row, r])", "const alias = presentComment", "presentComment(row, [])",
      "presentComment(row, [r])", "presentComment(row, {})", "presentComment(row, undefined)",
      "presentComment(row, null)", "presentComment(row, ...redactors)", "const value = { presentComment }"]
      .map((source) => [`import { presentComment } ${ref};`, source]),
    ...["P.presentComment(row)", "rows.map(P.presentComment)", "const { presentComment } = P", "const q = P", 'P["presentComment"](row, r)']
      .map((source) => [`import * as P ${ref};`, source]),
    [`import { presentComment as pc } ${ref};`, "rows.map(pc)"],
    [`import { presentComment as pc } ${ref};`, "export { pc }"],
    ["", `export { presentComment as pc } ${ref}`],
    ["", `export * ${ref}`],
  ].map(([imports, name]) => ({ name, rule: "present-call", files: { ...canonical, [consumer]: `${imports}\n${name};` } }));

  const badMerges = [
    "return [...s.allValues(), ...s.knownSecrets()]",
    "return s.allValues().concat(s.knownSecrets())",
    "return new Set([...s.allValues(), ...s.knownSecrets()])",
    "const a = s.allValues(); const b = s.knownSecrets(); return [...a, ...b]",
    "let a: string[]; a = s.allValues(); return a.concat(s.knownSecrets())",
    "const a = [...s.allValues()]; a.push(...s.knownSecrets()); return a",
    "const a: string[] = []; a.push(...s.allValues()); a.unshift(...s.knownSecrets()); return a",
  ].map((name) => ({ name, rule: "duplicate-secrets", files: { ...canonical, [consumer]: `export function secrets(s: ${sources}) { ${name}; }` } }));

  it.each<{ name: string; rule: string; files: Record<string, string> }>([
    ...badContracts,
    ...badCalls,
    ...badMerges,
    { name: "missing protected leaf", rule: "contract", files: { [presenter]: canonical[presenter] } },
    { name: "missing presenter", rule: "contract", files: { [leaf]: canonical[leaf] } },
    { name: "same-spelled type from another module", rule: "contract", files: {
      ...canonical, "server/types.ts": canonical[leaf],
      [presenter]: canonical[presenter].replace("../read-redact.js", "../types.js"),
    } },
    { name: "internal bare call", rule: "present-call", files: { ...canonical, [presenter]: `${canonical[presenter]}\npresentComment("row");` } },
    { name: "test bare call", rule: "present-call", files: { ...canonical, "tests/read.test.ts": 'import { presentComment } from "../server/api/present.js"; presentComment("row");' } },
    { name: "missing forbidden target", rule: "boundary", files: { ...canonical, [leaf]: `${canonical[leaf]}\nimport "./api/missing.js";` } },
    { name: "existing forbidden target", rule: "boundary", files: {
      ...canonical, "server/domain/private.ts": "export {};", [leaf]: `${canonical[leaf]}\nimport "./domain/private.js";`,
    } },
    { name: "dynamic target", rule: "boundary", files: { ...canonical, [leaf]: `${canonical[leaf]}\nconst target = './api/private.js'; void import(target);` } },
  ])("rejects $name", ({ files, rule }) => {
    const result = check(files);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`read-redact:${rule}:`);
    for (const other of rules) if (other !== rule) expect(result.stderr).not.toContain(`read-redact:${other}:`);
  });
});

describe("stdio MCP architecture boundary", () => {
  it("rejects direct stdio server imports", () => {
    const { root, baselinePath } = fixture({
      "cli/mcp.ts": 'import "../server/version.js";',
      "server/version.ts": "export {};",
    }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("cli-mcp: cli/mcp.ts:1");
  });

  it("accepts a real CLI/shared closure and leaves unrelated server-capable CLI entries alone", () => {
    const { root, baselinePath } = fixture({
      "cli/mcp.ts": 'import "node:url"; import "./mcp-tools.js";',
      "cli/mcp-tools.ts": 'import "./agent-config.js";',
      "cli/agent-config.ts": 'import "node:fs"; import "../shared/env-contract.js";',
      "shared/env-contract.ts": 'import "./data.json";',
      "shared/data.json": "{}",
      "cli/folio.ts": 'import "../server/app.js";',
      "cli/site-passphrase.ts": 'import "../server/app.js";',
      "server/app.ts": "export {};",
    }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("cli-mcp:");
  });

  it.each([
    ["type import", "cli/mcp-tools.ts", 'import type { Version } from "../server/version.js";'],
    ["re-export", "cli/mcp-tools.ts", 'export { version } from "../server/version.js";'],
    ["literal import()", "cli/mcp-tools.ts", 'void import("../server/version.js");'],
    ["type import()", "cli/mcp-tools.ts", 'type Version = import("../server/version.js").Version;'],
    ["extra entry", "cli/mcp-extra.ts", 'import "../server/version.js";'],
    ["nested entry", "cli/mcp/sub.ts", 'void import("../../server/version.js");'],
    ["transitive CLI dependency", "cli/helper.ts", 'import "../server/version.js";'],
    ["computed shared import", "shared/helper.ts", 'void import(process.argv[2]);'],
    ["shared local resolution", "shared/helper.ts", 'void import.meta.resolve("./other.js");'],
    ["shared loader access", "shared/helper.ts", 'process.getBuiltinModule("module");'],
    ["shared non-scanned target", "shared/helper.ts", 'import "../scripts/tool.mjs";'],
    ["shared root config", "shared/helper.ts", 'import "../vite.config.ts";'],
    ["local resolution", "cli/mcp.ts", 'void import.meta.resolve("./mcp-tools.js");'],
    ["missing target", "cli/mcp.ts", 'import "../server/missing.js";'],
    ["file URL", "cli/mcp.ts", 'import "file:///tmp/server/version.js";'],
    ["absolute path", "cli/mcp.ts", 'import "/abs/server/version.js";'],
    ["bare loader", "cli/mcp.ts", 'import "module";'],
    ["Node loader", "cli/mcp.ts", 'import "node:module";'],
    ["unclassified package", "cli/mcp.ts", 'import "typescript";'],
    ["alias", "cli/mcp.ts", 'import "@shared/other.js";'],
    ["computed import", "cli/mcp.ts", 'void import(process.argv[2]);'],
    ["require", "cli/mcp.ts", 'require("../server/version.js");'],
    ["import equals", "cli/mcp.ts", 'import version = require("../server/version.js");'],
    ["require.resolve", "cli/mcp.ts", 'require.resolve("./mcp-tools.js");'],
    ["getBuiltinModule capability", "cli/mcp.ts", 'const loader = process.getBuiltinModule; loader("module");'],
    ["import.meta.resolve capability", "cli/mcp.ts", 'const locate = import.meta.resolve;'],
    ["require.resolve capability", "cli/mcp.ts", 'const locate = require.resolve;'],
  ])("rejects %s with its own rule", (_label, from, statement) => {
    const { root, baselinePath } = fixture({
      "cli/mcp.ts": 'import "./helper.js";',
      "cli/mcp-tools.ts": "export {};",
      "cli/helper.ts": 'import "../shared/helper.js";',
      "shared/helper.ts": "export {};",
      "shared/other.ts": "export {};",
      "server/version.ts": 'export const version = "1"; export type Version = string;',
      "scripts/tool.mjs": "export {};",
      "vite.config.ts": "export {};",
      [from]: statement,
    }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`cli-mcp: ${from}:1`);
  });

  it("rejects createRequire even when it is obtained from a builtin lookup", () => {
    const { root, baselinePath } = fixture({
      "cli/mcp.ts": 'const loaders = process.getBuiltinModule("module");\nloaders.createRequire(import.meta.url);',
    }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("cli-mcp: cli/mcp.ts:2 禁止调用 createRequire");
  });

  it.each(["entry", "candidate"])("rejects a symlink %s without weakening integrity checks", (kind) => {
    const { root, baselinePath } = fixture({
      "server/version.ts": "export {};",
      "cli/regular.ts": "export {};",
      ...(kind === "candidate" ? { "cli/mcp.ts": 'import "./linked.js";' } : {}),
    }, baseline());
    const link = kind === "entry" ? "cli/mcp.ts" : "cli/linked.js";
    symlinkSync("../server/version.ts", path.join(root, link));
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("integrity:");
    expect(result.stderr).toContain(kind === "entry" ? "cli-mcp: cli/mcp.ts 入口存在但非可扫描" : "cli-mcp: cli/mcp.ts:1 无法信任本地依赖");
    expect(result.stderr).toContain(link);
  });

  it("rejects an exact JSON symlink even when its resolved file is inside shared", () => {
    const { root, baselinePath } = fixture({
      "cli/mcp.ts": 'import "./data.json";',
      "shared/data.json": "{}",
    }, baseline());
    symlinkSync("../shared/data.json", path.join(root, "cli/data.json"));
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("cli-mcp: cli/mcp.ts:1 无法信任本地依赖 ./data.json（优先候选 cli/data.json 为 symlink）");
  });
});

describe("domain database access architecture gate", () => {
  const domain = "server/domain/example.ts";
  const support = {
    "server/store/index.ts": "export class FolioStore { readonly db = {}; }\n",
    "server/types.ts": "export interface Ctx { store: { db: unknown } }\n",
  };
  const imports = 'import { FolioStore } from "../store/index.js"; import type { Ctx } from "../types.js";\n';

  it.each([
    ["property", "function bad(store: FolioStore) { return store.db; }", 2],
    ["optional property", "function bad(store: FolioStore) { return store?.db; }", 2],
    ["double-quoted key", 'function bad(store: FolioStore) { return store["db"]; }', 2],
    ["single-quoted key", "function bad(store: FolioStore) { return store['db']; }", 2],
    ["template literal key", "function bad(store: FolioStore) { return store[`db`]; }", 2],
    ["optional element", 'function bad(store: FolioStore) { return store?.["db"]; }', 2],
    ["lexical key", 'function bad(store: FolioStore) { const k = "db"; return store[k]; }', 2],
    ["concatenated key", 'function bad(store: FolioStore) { return store["d" + "b"]; }', 2],
    ["interpolated key", 'function bad(store: FolioStore) { const k = "d"; return store[`${k}b`]; }', 2],
    ["external ctx.store", "function bad(ctx: Ctx) { return ctx.store.db; }", 2],
    ["class field", "class C { repo!: FolioStore; read() { return this.repo.db; } }", 2],
    ["parameter property", "class C { constructor(readonly repo: FolioStore) {} read() { return this.repo.db; } }", 2],
    ["disguised constructor", "const view = new FolioStore();\nvoid view.db;", 3],
    ["type alias and utility type", 'type View = Readonly<Pick<FolioStore, "db">>; function bad(view: View) { return view.db; }', 2],
    ["generic alias receiver", "type View<T> = T; function bad(view: View<FolioStore>) { return view.db; }", 2],
    ["generic alias member", "type Box<T> = { repo: T }; function bad(box: Box<FolioStore>) { return box.repo.db; }", 2],
    ["generic interface member", "interface Box<T> { repo: T } function bad(box: Box<FolioStore>) { return box.repo.db; }", 2],
    ["interface member", "interface Box { repo: FolioStore } function bad(box: Box) { return box.repo.db; }", 2],
    ["session-watch dependency member", "type SessionWatchDeliveryDeps = { store: FolioStore };\nfunction bad(deps: SessionWatchDeliveryDeps) { return deps.store.db; }", 3],
    ["static indexed receiver", 'type Deps = { store: FolioStore };\nfunction bad(store: Deps["store"]) { return store.db.open; }', 3],
    ["static indexed destructuring", 'type Deps = { store: FolioStore };\nfunction bad(view: Deps["store"]) { const { db } = view; return db; }', 3],
    ["static indexed parameter destructuring", 'type Deps = { store: FolioStore };\nfunction bad({ db }: Deps["store"]) { return db; }', 3],
    ["no-substitution template type key", 'type Deps = { store: FolioStore };\nfunction bad(view: Deps[`store`]) { return view.db; }', 3],
    ["nested static indexes through a generic alias", 'type Box<T> = { inner: { store: T } };\nfunction bad(view: Box<FolioStore>["inner"]["store"]) { return view.db; }', 3],
    ["static union of keys through an intersected union", 'type Deps = { a: FolioStore; b: {} } & ({ x: 1 } | { y: 2 });\nfunction bad(view: Deps["a" | "b"]) { return view.db; }', 3],
    ["static index through one interface base", 'interface Box<T> { store: T } interface Deps extends Box<FolioStore> {}\nfunction bad(view: Deps["store"]) { return view.db; }', 3],
    ["static index through multiple interface bases", 'interface Box<T> { store: T } interface Mid<U> extends Box<U> {} interface Deps extends Mid<FolioStore> {}\nfunction bad(view: Deps["store"]) { const { db } = view; return db; }', 3],
    ["different static keys on a self-referencing type", 'type Deps = { a: Deps["b"]; b: FolioStore };\nfunction bad(view: Deps["a"]) { return view.db; }', 3],
    ["different nested keys at equal depth", 'type D = { group: { alias: D["group"]["real"]; real: FolioStore } };\nfunction bad(view: D["group"]["alias"]) { return view.db; }', 3],
    ["a deeper projection after a recursive member selection", 'type G = D["group"]; type D = { group: { alias: G["inner"]["alias"]; inner: { alias: FolioStore } } };\nfunction bad(view: G["alias"]) { return view.db; }', 3],
    ["nested instantiations of a generic indexed alias", 'type Member<T extends { store: unknown }> = T["store"]; type D = { store: { store: FolioStore } };\nfunction bad(view: Member<Member<D>>) { return view.db; }', 3],
    ["nested instantiations through a generic forwarding alias", 'type Member<T extends { store: unknown }> = T["store"]; type Get<T extends { store: unknown }> = Member<T>; type D = { store: { store: FolioStore } };\nfunction bad(view: Get<Get<D>>) { return view.db; }', 3],
    ["a generic class base constructor parameter property", 'class Box<T> { constructor(readonly store: T) {} } class Deps extends Box<FolioStore> {}\nfunction bad(view: Deps["store"]) { return view.db; }', 3],
    ["20-hop non-circular alias chain", [
      "type A0 = FolioStore;",
      ...Array.from({ length: 20 }, (_, i) => `type A${i + 1} = A${i};`),
      "function bad(store: A20) { return store.db; }",
    ].join("\n"), 23],
    ["structural initialization", "function bad(store: FolioStore) { const view: { readonly db: unknown } = store;\nreturn view.db; }", 3],
    ["structural assignment", "function bad(store: FolioStore) { let view: { readonly db: unknown }; view = store;\nreturn view.db; }", 3],
    ["structural nullish assignment", "function bad(store: FolioStore) { let view: { readonly db: unknown } | undefined; view ??= store;\nreturn view.db; }", 3],
    ["structural logical OR assignment", "function bad(store: FolioStore) { let view: { readonly db: unknown } | undefined; view ||= store;\nreturn view.db; }", 3],
    ["structural logical AND assignment", "function bad(store: FolioStore, view: { readonly db: unknown }) { view &&= store;\nreturn view.db; }", 3],
    ["structural cast", "function bad(store: FolioStore) { return (store as { db: unknown }).db; }", 2],
    ["asserted FolioStore", "function bad(value: unknown) { return (value as FolioStore).db; }", 2],
    ["satisfies FolioStore", "function bad(value: { db: object }) { return (value satisfies FolioStore).db; }", 2],
    ["structural alias of external store", "function bad(ctx: Ctx) { const view: { db: unknown } = ctx.store;\nreturn view.db; }", 3],
    ["typed healthStore", "function bad(healthStore: FolioStore) { return healthStore.db; }", 2],
    ["alias of typed healthStore", "function bad(healthStore: FolioStore) { const s = healthStore; return s.db; }", 2],
    ["receiver alias", "function bad(store: FolioStore) { const s = store; return s.db; }", 2],
    ["receiver alias from binding", "function bad(ctx: Ctx) { const { store: s } = ctx; return s.db; }", 2],
    ["receiver alias from assignment binding", "function bad(ctx: Ctx) { let s; ({ store: s } = ctx); return s.db; }", 2],
    ["receiver object property", "function bad(store: FolioStore) { const box = { store }; return box.store.db; }", 2],
    ["external receiver under renamed object property", "function bad(ctx: Ctx) { const box = { repo: ctx.store };\nreturn box.repo.db; }", 3],
    ["Store assignment through a property", "class C { repo!: { db: unknown }; set(store: FolioStore) { this.repo = store; }\nread() { return this.repo.db; } }", 3],
    ["Store assignment through a statically indexed property", 'class C { repo!: { db: unknown }; set(store: FolioStore) { this["re" + "po"] = store; }\nread() { return this.repo.db; } }', 3],
    ["spread receiver", "function bad(store: FolioStore) { const view = { ...store }; return view.db; }", 2],
    ["variable binding", "function bad(store: FolioStore) { const { db } = store; }", 2],
    ["parameter binding", "function bad({ db }: FolioStore) { return db; }", 2],
    ["contextual nested parameter binding", "const bad: (c: { repo: FolioStore }) => unknown = ({ repo: { db } }) => db;", 2],
    ["contextual parameter alias binding", "const bad: (c: { repo: FolioStore }) => unknown = ({ repo: s }) => s.db;", 2],
    ["unknown parameter alias binding", "const bad = ({ store: s }) => s.db;", 2],
    ["nested binding", "function bad(ctx: Ctx) { const { store: { db } } = ctx; }", 2],
    ["renamed binding", "function bad(store: FolioStore) { const { db: raw } = store; }", 2],
    ["computed binding", 'function bad(store: FolioStore) { const { ["db"]: raw } = store; }', 2],
    ["assignment binding", "function bad(store: FolioStore) { let db; ({ db } = store); }", 2],
    ["renamed assignment binding", "function bad(store: FolioStore) { let raw; ({ db: raw } = store); }", 2],
    ["Reflect.get", 'function bad(store: FolioStore) { return Reflect.get(store, "db"); }', 2],
    ["Reflect.get member alias", 'const get = Reflect.get;\nfunction bad(store: FolioStore) { return get(store, "db"); }', 3],
    ["Reflect.get binding alias", 'const { get: rg } = Reflect;\nfunction bad(store: FolioStore) { return rg(store, "db"); }', 3],
    ["Reflect receiver alias", 'const R = Reflect;\nfunction bad(store: FolioStore) { return R.get(store, "db"); }', 3],
    ["Object.getOwnPropertyDescriptor", 'function bad(store: FolioStore) { return Object.getOwnPropertyDescriptor(store, "db"); }', 2],
    ["descriptor member alias", 'const desc = Object.getOwnPropertyDescriptor;\nfunction bad(store: FolioStore) { return desc(store, "db"); }', 3],
    ["descriptor binding alias", 'const { getOwnPropertyDescriptor: desc } = Object;\nfunction bad(store: FolioStore) { return desc(store, "db"); }', 3],
    ["Object receiver alias", 'const O = Object;\nfunction bad(store: FolioStore) { return O.getOwnPropertyDescriptor(store, "db"); }', 3],
  ] as const)("rejects %s with exactly one diagnostic", (_name, source, line) => {
    const { root, baselinePath } = fixture({ ...support, [domain]: `${imports}${source}\n` }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.trimEnd().split("\n")).toEqual([
      expect.stringMatching(new RegExp(`^domain-db: ${domain.replaceAll(".", "\\.")}:${line}(?:$| )`)),
      "不得通过调高基线绕过；基线只允许收紧。",
    ]);
  });

  it.each([
    ["typed non-store healthStore", "function readHealth(healthStore: { db: string }) { return healthStore.db; }"],
    ["annotated non-store alias", "function readHealth(healthStore: { db: string }) { const s = healthStore; return s.db; }"],
    ["literal healthStore", 'const healthStore = { db: "ok" }; export const v = healthStore.db;'],
    ["non-store alias named store", 'const healthStore = { db: "ok" }; const store = healthStore; export const v = store.db;'],
    ["indirect non-store assignment", 'const other = { db: "ok" }; let store; store = other; const s = store; export const v = s.db;'],
    ["non-store type alias", "type HealthStore = { db: string }; function f(h: HealthStore) { const s = h; return s.db; }"],
    ["non-store generic alias", "type View<T> = T; function f(healthStore: View<{ db: string }>) { return healthStore.db; }"],
    ["non-store generic member", "interface Box<T> { store: T } function f(b: Box<{ db: string }>) { return b.store.db; }"],
    ["non-store member", "type Box = { store: { db: string } }; function f(b: Box) { return b.store.db; }"],
    ["same-shaped session-watch dependency with a non-store member", "type SessionWatchDeliveryDeps = { store: { db: { open: boolean } } }; function f(deps: SessionWatchDeliveryDeps) { return deps.store.db.open; }"],
    ["same-shaped static index of a non-store", 'type Other = { store: { db: { open: boolean } } }; function f(store: Other["store"]) { const { db } = store; return db.open && store.db.open; }'],
    ["static index of a non-store inherited member", 'interface Box<T> { store: T } interface Other extends Box<{ db: { open: boolean } }> {} function f(store: Other["store"]) { const { db } = store; return db.open && store.db.open; }'],
    ["static index of a non-store in an intersection", 'type Safe = { store: { db: { open: boolean } } } & { x: 1 }; function f(store: Safe["store"]) { return store.db.open; }'],
    ["static index through different nested keys of a non-store", 'type D = { group: { alias: D["group"]["real"]; real: { db: string } } }; function f(store: D["group"]["alias"]) { return store.db; }'],
    ["non-store member guaranteed by an intersected union", 'type Safe = { store: { db: string } } & ({ store: { db: string; open: boolean } } | { flag: true }); function f(store: Safe["store"]) { return store.db; }'],
    ["non-store instance member shadowed only on the static side", 'class Box<T> { store!: T } class Safe extends Box<{ db: string }> { static store: FolioStore } function f(store: Safe["store"]) { return store.db; }'],
    ["nested instantiations resolving a non-store member", 'type Member<T extends { store: unknown }> = T["store"]; type D = { store: { store: { db: string } } }; function f(store: Member<Member<D>>) { return store.db; }'],
    ["circular types with a non-store member", 'type A = { again: A["again"]; store: { db: { open: boolean } } }; function f(view: A["again"], store: A["store"]) { return [view.db, store.db.open]; }'],
    ["growing circular indexed types terminate", 'type A = A["next"]; function f(view: A["next"]) { return view.db; }'],
    ["growing circular generic indexes terminate", 'type Loop<T> = Loop<{ next: T }>["next"]; function f(view: Loop<{}>) { return view.db; }'],
    ["non-store members selected by a dynamic type key", "type Other = { primary: { db: { open: boolean } }; secondary: { db: { open: boolean } } }; function f(store: Other[keyof Other]) { return store.db.open; }"],
    ["non-store destructured alias", "type Box = { store: { db: string } }; function f(b: Box) { const { store: s } = b; return s.db; }"],
    ["non-store property assignment", 'const health = { db: "ok" }; const box = { store: health }; export const v = box.store.db;'],
    ["non-store indexed property assignment", 'class C { store!: { db: string }; set() { this["store"] = { db: "ok" }; } read() { return this.store.db; } }'],
    ["non-store contextual parameter", "const f: (c: { store: { db: string } }) => unknown = ({ store: { db } }) => db;"],
    ["non-store member on a cast object", "function f(b: unknown) { return (b as { store: { db: string } }).store.db; }"],
    ["reflection used on non-store", 'const get = Reflect.get; function f(healthStore: { db: string }) { return get(healthStore, "db"); }'],
    ["other key assigned to db", "function f(store: FolioStore) { const { other: db } = store; return db; }"],
    ["shadowed key", 'const k = "db"; function f(store: FolioStore) { const k = "id"; return store[k]; }'],
    ["shadowed reflection alias", 'const get = Reflect.get; function f(store: FolioStore) { const get = (...args: unknown[]) => args; return get(store, "db"); }'],
    ["shadowed Reflect and Object", 'function f(store: FolioStore, Reflect = { get: String }, Object = { getOwnPropertyDescriptor: String }) { return [Reflect.get(store, "db"), Object.getOwnPropertyDescriptor(store, "db")]; }'],
    ["comment and strings", '// store.db\nexport const label = "store.db"; export const template = `store["db"]`;'],
    ["controlled capabilities", "function f(store: FolioStore) { return store.isOpen() ? store.inTransaction() : store.readTransaction(() => 1); }"],
  ] as const)("allows %s", (_name, source) => {
    const { root, baselinePath } = fixture({ ...support, [domain]: `${imports}${source}\n` }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it.each([
    "server/store/other.ts",
    "server/resource-migration/apply.ts",
    "server/resource-migration/evaluate.ts",
    "server/resource-migration/inspect.ts",
    "cli/site-passphrase.ts",
    "cli/resource-migration.ts",
  ])("allows direct access in %s", (file) => {
    const { root, baselinePath } = fixture({ [file]: "export function f(store: unknown) { return store.db; }\n" }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });
});

describe("client effect language boundary", () => {
  const component = "client/src/views/settings.tsx";
  const share = "client/src/views/share-page.tsx";
  const shareImports = `
    import { useEffect, useRef } from "react";
    import { useLanguage, useTranslator } from "@/lib/language";
    import { SHARE_HEADER } from "@shared/share-link";
    import { FOLIO_LANGUAGE_HEADER } from "@shared/dto/common";
    const language = useLanguage(), t = useTranslator(), token = "token";
    const loadRef = useRef(null);
  `;
  const shareHeaders = "{ [SHARE_HEADER]: token, [FOLIO_LANGUAGE_HEADER]: language }";
  const shareOptions = `credentials: "omit", cache: "no-store", headers: ${shareHeaders}`;
  const shareCall = `fetch("/api/share", { ${shareOptions} })`;
  const shareEffect = `useEffect(() => {
    const load = () => ${shareCall};
    loadRef.current = load;
    void load();
  }, [token, language]);`;
  const sharePoll = `useEffect(() => {
    const poll = setInterval(() => { void loadRef.current?.(); }, 1000);
    return () => clearInterval(poll);
  }, [token]);`;

  function check(file: string, source: string, invalidLines: number[] = []) {
    const { root, baselinePath } = fixture({ [file]: source }, baseline());
    const result = run(root, baselinePath);
    expect(result.status, result.stderr).toBe(invalidLines.length ? 1 : 0);
    if (!invalidLines.length) {
      expect(result.stderr).toBe("");
      return;
    }
    const diagnostics = result.stderr.trim().split("\n").slice(0, -1);
    expect(diagnostics).toHaveLength(invalidLines.length);
    for (const [index, line] of invalidLines.entries()) {
      expect(diagnostics[index]).toContain(`client-effect-language: ${file}:${line} `);
    }
  }

  it.each([
    ["DeskApi request and language", `useEffect(() => { void api.request("/x"); }, [language]);`],
    ["DeskApi request and translator", `useEffect(() => { void api.request("/x"); }, [t]);`],
    ["fetch and language", `useEffect(() => { void fetch("/x"); }, [language]);`],
    ["fetch and translator", `useEffect(() => { void fetch("/x"); }, [t]);`],
    ["DeskApi requestText", `useEffect(() => { void api?.["requestText"]?.("/x"); }, [language]);`],
    ["aliased DeskApi upload", `import { api as desk } from "@/lib/api"; useEffect(() => { void desk.upload("/x", data); }, [language]);`],
    ["window.fetch", `useEffect(() => { void window.fetch("/x"); }, [language]);`],
    ["globalThis.fetch", `useEffect(() => { void globalThis.fetch("/x"); }, [language]);`],
    ["self.fetch", `useEffect(() => { void self["fetch"]("/x"); }, [language]);`],
    ["XMLHttpRequest", `useEffect(() => { const xhr = new XMLHttpRequest(); xhr.send(); }, [language]);`],
    ["EventSource", `useEffect(() => { const stream = new EventSource("/x"); return () => stream.close(); }, [language]);`],
    ["aliased language hook", `import { useLanguage as useLang } from "@/lib/language"; const lang = useLang(), locale = lang; useEffect(() => { void fetch("/x"); }, [locale]);`],
    ["aliased translator hook", `import { useTranslator as useTr } from "@/lib/language"; const tr = useTr(); useEffect(() => { void fetch("/x"); }, [tr]);`],
    ["namespace language hook", `import * as i18n from "@/lib/language"; const lang = i18n.useLanguage(); useEffect(() => { void fetch("/x"); }, [lang]);`],
    ["namespace translator hook", `import * as i18n from "@/lib/language"; const tr = i18n.useTranslator(); useEffect(() => { void fetch("/x"); }, [tr]);`],
    ["direct language hook dependency", `useEffect(() => { void fetch("/x"); }, [useLanguage()]);`],
    ["direct translator hook dependency", `useEffect(() => { void fetch("/x"); }, [useTranslator()]);`],
    ["transitive callback and memo", `const render = useMemo(() => ({ t }), [t]); const load = useCallback(() => api.request("/x"), [render]); useEffect(() => { void load(); }, [load]);`],
    ["memoized network function", `const load = useMemo(() => () => api.request("/x"), [language]); useEffect(() => { void load(); }, [load]);`],
    ["aliased dependency array", `const original = [language], deps = original; useEffect(() => { void fetch("/x"); }, deps);`],
    ["transitive function declarations", `function load() { return send(); } function send() { return api.request("/x"); } useEffect(() => { void load(); }, [t]);`],
    ["effect cleanup", `useEffect(() => () => { void fetch("/x"); }, [language]);`],
    ["layout effect", `useLayoutEffect(() => { void fetch("/x"); }, [language]);`],
    ["React effect", `import React from "react"; React.useEffect(() => { void fetch("/x"); }, [language]);`],
    ["namespace effect", `import * as R from "react"; R.useEffect(() => { void fetch("/x"); }, [language]);`],
    ["aliased effect import", `import { useEffect as fx } from "react"; fx(() => { void fetch("/x"); }, [language]);`],
    ["network through ref", `const ref = useRef(null); const load = () => fetch("/x"); useEffect(() => { ref.current = load; }, []); useEffect(() => ref.current?.(), [language]);`],
  ])("rejects %s", (_label, source) => check(component, source, [1]));

  it.each([
    ["presentation memo", `const label = useMemo(() => t(project.name), [project, t, language]);`],
    ["explicit business reload", `const reload = useCallback(() => api.request("/x"), [onExpired]); const button = <Button onClick={() => void reload()} />;`],
    ["business-only effect dependencies", `useEffect(() => { void api.request("/x"); }, [applyConfig, onExpired]);`],
    ["non-network layout effect", `useLayoutEffect(() => { document.documentElement.lang = language; api.language = language; }, [language]);`],
    ["network words without calls", `useEffect(() => { /* api.request / fetch() */ log("api.request('/x')"); }, [language]);`],
    ["shadowed network and presentation symbols", `const language = "fixed"; useEffect(() => { void fetch("/x"); }, [language]); function Local() { const fetch = (x) => x; useEffect(() => fetch(t), [t]); }`],
  ])("permits %s", (_label, source) => check(component, source));

  it("permits the single existing share GET and business-only poll", () => {
    check(share, `${shareImports.trim()}\n${shareEffect}\n${sharePoll}`);
  });

  it.each([
    ["different URL", shareEffect.replace("/api/share", "/api/other")],
    ["second request", shareEffect.replace("void load();", `void load(); void ${shareCall};`)],
    ["translator dependency", shareEffect.replace("token, language", "token, language, t")],
    ["DeskApi request", shareEffect.replace("fetch(", "api.request(")],
    ["duplicate normalized header", shareEffect.replace("language }", 'language, "X-Folio-Language": "zh-CN" }')],
    ["unknown computed header", shareEffect.replace("language }", 'language, [otherHeader]: "zh-CN" }')],
    ["third static header", shareEffect.replace("language }", 'language, extra: "zh-CN" }')],
    ["static stand-in for imported header", shareEffect.replace("[FOLIO_LANGUAGE_HEADER]", '"x-folio-language"')],
    ["shadowed header binding", shareEffect.replace("    const load", '    const FOLIO_LANGUAGE_HEADER = "x-folio-language"; const load')],
    ["different language value", shareEffect.replace(": language }", ': "zh-CN" }')],
    ["non-GET method", shareEffect.replace(shareOptions, `method: "POST", ${shareOptions}`)],
    ["duplicate option keys", shareEffect.replace(shareOptions, `method: "GET", method: "GET", ${shareOptions}`)],
    ["missing credentials", shareEffect.replace('credentials: "omit", ', "")],
    ["changed credentials", shareEffect.replace('"omit"', '"include"')],
    ["unknown option", shareEffect.replace(shareOptions, `body: "", ${shareOptions}`)],
    ["computed option", shareEffect.replace("credentials:", '["credentials"]:')],
    ["option spread", shareEffect.replace(shareOptions, `...extraOptions, ${shareOptions}`)],
    ["header spread", shareEffect.replace("language }", "language, ...extraHeaders }")],
  ])("rejects a share GET with %s", (_label, source) => {
    const imports = shareImports.trim();
    check(share, `${imports}\n${source}`, [imports.split("\n").length + 1]);
  });

  it.each([
    ["copied share effect", shareEffect],
    ["new equivalent share effect", `useEffect(() => { void ${shareCall}; }, [language]);`],
  ])("rejects both matches with a %s", (_label, second) => {
    const firstLine = shareImports.trim().split("\n").length + 1;
    check(share, `${shareImports.trim()}\n${shareEffect}\n${second}`, [firstLine, firstLine + shareEffect.split("\n").length]);
  });

  it.each([
    ["invokes the ref", sharePoll],
    ["passes the ref callback to a timer", `useEffect(() => { if (loadRef.current) setInterval(loadRef.current, 1000); }, [token]);`],
  ])("rejects a language-dependent share poll that %s", (_label, poll) => {
    const prelude = `${shareImports.trim()}\n${shareEffect}`;
    check(share, `${prelude}\n${poll.replace("[token]", "[token, language]")}`, [prelude.split("\n").length + 1]);
  });
});

function run(root: string, baselinePath: string) {
  return spawnSync(process.execPath, [script, "--root", root, "--baseline", baselinePath], { encoding: "utf8" });
}

function readMetrics(root: string): Record<string, unknown> {
  const metricsScript = path.join(repoRoot, "scripts/arch-metrics.mjs");
  const result = spawnSync(process.execPath, [metricsScript, "--root", root], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
}

function fixture(files: Record<string, string>, document: BaselineDocument) {
  const root = mkdtempSync(path.join(tmpdir(), "folio-arch-"));
  dirs.push(root);
  const allFiles: Record<string, string> = { ...files };
  if (!Object.hasOwn(allFiles, "AGENTS.md")) {
    const anchor = Object.keys(files)[0] ?? "AGENTS.md";
    allFiles["AGENTS.md"] = [
      "## Where to Edit (改 X 去哪里)",
      "",
      `Start from the module README: [guide](${anchor}).`,
      "",
      "| 改动 | 先改这些路径 |",
      "| --- | --- |",
      `| 示例 | \`${anchor}\` |`,
      "",
    ].join("\n");
  }
  for (const [rel, text] of Object.entries(allFiles)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  const baselinePath = path.join(root, "baseline.json");
  writeFileSync(baselinePath, JSON.stringify(document));
  return { root, baselinePath };
}

function lines(count: number) {
  return Array.from({ length: count }, () => "x").join("\n");
}

function exception(maxLines: number, reason = "存量受控例外"): { maxLines: number; reason: string } {
  return { maxLines, reason };
}

function baseline(patch: {
  version?: number;
  baseCommit?: string;
  maxFileLines?: number;
  over800?: Record<string, unknown>;
  extra?: Record<string, unknown>;
} = {}): BaselineDocument {
  return {
    version: patch.version ?? 2,
    baseCommit: patch.baseCommit ?? "0".repeat(40),
    maxFileLines: patch.maxFileLines ?? 800,
    over800: (patch.over800 ?? {}) as ArchitectureBaseline["over800"],
    ...patch.extra,
  };
}