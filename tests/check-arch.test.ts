import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
const helperNames = ["text", "requiredRunId", "parseStatus", "optionalId", "optionalText", "stringList"];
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
        "client/src/ui.tsx": "import \"../../shared/types.js\";\n",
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
        files: { "client/src/ui.tsx": "import \"../../server/app.js\";\n", "server/app.ts": "export {}\n" },
        reason: "client 只能依赖 client 或 shared",
        file: "client/src/ui.tsx:1",
      },
      {
        files: { "client/src/ui.tsx": "import \"../../cli/main.js\";\n", "cli/main.ts": "export {}\n" },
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

  it("blocks all four cross-layer edges with file:line and no baseline exemption", () => {
    const cases: Array<{
      key: "domainToPaseo" | "domainToApiPresent" | "serviceToRouteModule" | "paseoToDomain";
      edge: string;
      files: Record<string, string>;
    }> = [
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

  it("blocks local validation helper copies outside server/http/validate.ts", () => {
    for (const name of helperNames) {
      const copy = fixture(
        { "server/dup.ts": `export function ${name}() {\n  return 1;\n}\n` },
        baseline(),
      );
      const copyRun = run(copy.root, copy.baselinePath);
      expect(copyRun.status).toBe(1);
      expect(copyRun.stderr).toContain(`helper: server/dup.ts:1`);
      expect(copyRun.stderr).toContain(`本地校验原语 ${name}`);
    }

    const centralized = fixture(
      {
        "server/http/validate.ts": helperNames
          .map((name) => `export function ${name}() {\n  return 1;\n}\n`)
          .join(""),
      },
      baseline(),
    );
    expect(run(centralized.root, centralized.baselinePath).status).toBe(0);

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
    expect(run(decoys.root, decoys.baselinePath).status).toBe(0);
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

function run(root: string, baselinePath: string) {
  return spawnSync(process.execPath, [script, "--root", root, "--baseline", baselinePath], { encoding: "utf8" });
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