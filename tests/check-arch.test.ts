import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

interface ArchitectureBaseline {
  version: number;
  baseCommit: string;
  maxFileLines: number;
  cycles: string[][];
  crossLayerEdges: {
    domainToPaseo: string[];
    domainToApiPresent: string[];
    serviceToRouteModule: string[];
    paseoToDomain: string[];
  };
  over800: Record<string, number>;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/check-arch.mjs");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("architecture ratchet", () => {
  it("passes a clean tree and a strictly smaller tree", () => {
    const clean = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    const cleanRun = run(clean.root, clean.baselinePath);
    expect(cleanRun.status).toBe(0);
    expect(cleanRun.stdout).toContain("architecture check passed");
    expect(cleanRun.stderr).toBe("");

    const smaller = fixture(
      {
        "server/a.ts": "export {}\n",
        "server/b.ts": "export {}\n",
        "server/domain/core.ts": "export {}\n",
        "server/paseo/bridge.ts": "export {}\n",
        "server/big.ts": lines(801),
      },
      baseline({
        cycles: [["server/a.ts", "server/b.ts"]],
        crossLayerEdges: { domainToPaseo: ["server/domain/core.ts -> server/paseo/bridge.ts"] },
        over800: { "server/big.ts": 900 },
      }),
    );
    const smallerRun = run(smaller.root, smaller.baselinePath);
    expect(smallerRun.status).toBe(0);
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

  it("blocks new, replacement, expanded, and merged cycles but allows a shrink", () => {
    const grown = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "import \"./a.js\";\n",
        "server/c.ts": "import \"./d.js\";\n",
        "server/d.ts": "import \"./c.js\";\n",
      },
      baseline({ cycles: [["server/a.ts", "server/b.ts"]] }),
    );
    const grownRun = run(grown.root, grown.baselinePath);
    expect(grownRun.status).toBe(1);
    expect(grownRun.stderr).toContain("当前环数量 2 超过基线 1");
    expect(grownRun.stderr).toContain("server/c.ts");

    const replaced = fixture(
      {
        "server/c.ts": "import \"./d.js\";\n",
        "server/d.ts": "import \"./c.js\";\n",
      },
      baseline({ cycles: [["server/a.ts", "server/b.ts"]] }),
    );
    const replacedRun = run(replaced.root, replaced.baselinePath);
    expect(replacedRun.status).toBe(1);
    expect(replacedRun.stderr).toContain("server/c.ts, server/d.ts");
    expect(replacedRun.stderr).toContain("不是任何基线环的子集");

    const expanded = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "import \"./c.js\";\n",
        "server/c.ts": "import \"./a.js\";\n",
      },
      baseline({ cycles: [["server/a.ts", "server/b.ts"]] }),
    );
    const expandedRun = run(expanded.root, expanded.baselinePath);
    expect(expandedRun.status).toBe(1);
    expect(expandedRun.stderr).toContain("server/a.ts, server/b.ts, server/c.ts");

    const merged = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "import \"./c.js\";\n",
        "server/c.ts": "import \"./d.js\";\n",
        "server/d.ts": "import \"./a.js\";\n",
      },
      baseline({ cycles: [["server/a.ts", "server/b.ts"], ["server/c.ts", "server/d.ts"]] }),
    );
    const mergedRun = run(merged.root, merged.baselinePath);
    expect(mergedRun.status).toBe(1);
    expect(mergedRun.stderr).toContain("server/a.ts, server/b.ts, server/c.ts, server/d.ts");

    const shrunk = fixture(
      {
        "server/a.ts": "import \"./b.js\";\n",
        "server/b.ts": "export {}\n",
      },
      baseline({ cycles: [["server/a.ts", "server/b.ts", "server/c.ts"]] }),
    );
    expect(run(shrunk.root, shrunk.baselinePath).status).toBe(0);
  });

  it("blocks new and replacement cross-layer edges and ignores line movement", () => {
    const cases: Array<{
      key: "domainToPaseo" | "domainToApiPresent" | "serviceToRouteModule" | "paseoToDomain";
      edge: string;
      files: Record<string, string>;
      moved: Record<string, string>;
      replacementEdge: string;
      replacementFiles: Record<string, string>;
    }> = [
      {
        key: "domainToPaseo" as const,
        edge: "server/domain/core.ts -> server/paseo/bridge.ts",
        files: {
          "server/domain/core.ts": "import \"../paseo/bridge.js\";\n",
          "server/paseo/bridge.ts": "export {}\n",
        },
        moved: {
          "server/domain/core.ts": "\nimport \"../paseo/bridge.js\";\n",
          "server/paseo/bridge.ts": "export {}\n",
        },
        replacementEdge: "server/domain/core.ts -> server/paseo/next.ts",
        replacementFiles: {
          "server/domain/core.ts": "import \"../paseo/next.js\";\n",
          "server/paseo/next.ts": "export {}\n",
        },
      },
      {
        key: "domainToApiPresent" as const,
        edge: "server/domain/core.ts -> server/app.ts",
        files: {
          "server/domain/core.ts": "import \"../app.js\";\n",
          "server/app.ts": "export {}\n",
        },
        moved: {
          "server/domain/core.ts": "\nimport \"../app.js\";\n",
          "server/app.ts": "export {}\n",
        },
        replacementEdge: "server/domain/core.ts -> server/present.ts",
        replacementFiles: {
          "server/domain/core.ts": "import \"../present.js\";\n",
          "server/present.ts": "export {}\n",
        },
      },
      {
        key: "serviceToRouteModule" as const,
        edge: "server/worker.ts -> server/app.ts",
        files: {
          "server/worker.ts": "import \"./app.js\";\n",
          "server/app.ts": "export function mountApp() {}\n",
        },
        moved: {
          "server/worker.ts": "\nimport \"./app.js\";\n",
          "server/app.ts": "export function mountApp() {}\n",
        },
        replacementEdge: "server/worker.ts -> server/http.ts",
        replacementFiles: {
          "server/worker.ts": "import \"./http.js\";\n",
          "server/http.ts": "export function mountHttp() {}\n",
        },
      },
      {
        key: "paseoToDomain" as const,
        edge: "server/paseo/bridge.ts -> server/domain/core.ts",
        files: {
          "server/paseo/bridge.ts": "import \"../domain/core.js\";\n",
          "server/domain/core.ts": "export {}\n",
        },
        moved: {
          "server/paseo/bridge.ts": "\nimport \"../domain/core.js\";\n",
          "server/domain/core.ts": "export {}\n",
        },
        replacementEdge: "server/paseo/bridge.ts -> server/domain/other.ts",
        replacementFiles: {
          "server/paseo/bridge.ts": "import \"../domain/other.js\";\n",
          "server/domain/other.ts": "export {}\n",
        },
      },
    ];

    for (const sample of cases) {
      const added = fixture(sample.files, baseline());
      const addedRun = run(added.root, added.baselinePath);
      expect(addedRun.status).toBe(1);
      expect(addedRun.stderr).toContain(`cross:${sample.key}: ${sample.edge} 出现 1 次，基线允许 0 次`);
      expect(addedRun.stderr).toContain(`${sample.edge.split(" -> ")[0]}:1`);

      const swapped = fixture(
        sample.replacementFiles,
        baseline({ crossLayerEdges: { [sample.key]: [sample.edge] } }),
      );
      const swappedRun = run(swapped.root, swapped.baselinePath);
      expect(swappedRun.status).toBe(1);
      expect(swappedRun.stderr).toContain(`${sample.replacementEdge} 出现 1 次，基线允许 0 次`);

      const moved = fixture(
        sample.moved,
        baseline({ crossLayerEdges: { [sample.key]: [sample.edge] } }),
      );
      expect(run(moved.root, moved.baselinePath).status).toBe(0);
    }

    const repeated = fixture(
      {
        "server/domain/core.ts": "import \"../paseo/bridge.js\";\nimport \"../paseo/bridge.js\";\n",
        "server/paseo/bridge.ts": "export {}\n",
      },
      baseline({ crossLayerEdges: { domainToPaseo: ["server/domain/core.ts -> server/paseo/bridge.ts"] } }),
    );
    const repeatedRun = run(repeated.root, repeated.baselinePath);
    expect(repeatedRun.status).toBe(1);
    expect(repeatedRun.stderr).toContain("出现 2 次，基线允许 1 次");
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
    expect(intoDomainRun.stderr).toContain("cross:paseoToDomain: server/paseo/bridge.ts -> server/domain/core.ts 出现 1 次，基线允许 0 次");

    const portOut = fixture(
      {
        "server/domain/ports/paseo.ts": "import \"../../paseo/official.js\";\n",
        "server/paseo/official.ts": "export {}\n",
      },
      baseline(),
    );
    const portOutRun = run(portOut.root, portOut.baselinePath);
    expect(portOutRun.status).toBe(1);
    expect(portOutRun.stderr).toContain("cross:domainToPaseo: server/domain/ports/paseo.ts -> server/paseo/official.ts 出现 1 次，基线允许 0 次");
  });

  it("blocks longer legacy files and new files over 800 lines, including an equal-count swap", () => {
    const longer = fixture(
      { "server/big.ts": lines(802) },
      baseline({ over800: { "server/big.ts": 801 } }),
    );
    const longerRun = run(longer.root, longer.baselinePath);
    expect(longerRun.status).toBe(1);
    expect(longerRun.stderr).toContain("over800: server/big.ts 为 802 行，超过基线上限 801");

    const swapped = fixture(
      { "server/other.ts": lines(801) },
      baseline({ over800: { "server/big.ts": 900 } }),
    );
    const swappedRun = run(swapped.root, swapped.baselinePath);
    expect(swappedRun.status).toBe(1);
    expect(swappedRun.stderr).toContain("over800: server/other.ts 为 801 行，超过 800 且不在基线中");

    const exact = fixture(
      { "server/big.ts": lines(801), "server/edge.ts": lines(800) },
      baseline({ over800: { "server/big.ts": 801 } }),
    );
    expect(run(exact.root, exact.baselinePath).status).toBe(0);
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
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/human/tasks.ts 出现 1 次，基线允许 0 次",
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
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/human/context.ts 出现 1 次，基线允许 0 次",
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
      "cross:serviceToRouteModule: server/service.ts -> server/api/human/tasks.ts 出现 1 次，基线允许 0 次",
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
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/present.ts 出现 1 次，基线允许 0 次",
    );

    const domainAgentMcp = fixture(
      {
        "server/domain/core.ts": "import \"../api/agent/mcp.js\";\n",
        "server/api/agent/mcp.ts": "export function mountAgentMcp() {}\n",
      },
      baseline(),
    );
    expect(run(domainAgentMcp.root, domainAgentMcp.baselinePath).stderr).toContain(
      "cross:domainToApiPresent: server/domain/core.ts -> server/api/agent/mcp.ts 出现 1 次，基线允许 0 次",
    );

    const serviceAgentOps = fixture(
      {
        "server/service.ts": "import \"./api/agent/ops.js\";\n",
        "server/api/agent/ops.ts": "export const readTaskContext = 1;\n",
      },
      baseline(),
    );
    expect(run(serviceAgentOps.root, serviceAgentOps.baselinePath).stderr).toContain(
      "cross:serviceToRouteModule: server/service.ts -> server/api/agent/ops.ts 出现 1 次，基线允许 0 次",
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
      },
      baseline(),
    );
    const result = run(both.root, both.baselinePath);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("shared 只能依赖 shared");
    expect(result.stderr).toContain("server/new.ts 为 801 行");
  });

  it("rejects a missing, corrupt, or illegal baseline", () => {
    const tree = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    const missing = run(tree.root, path.join(tree.root, "missing.json"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("baseline: 找不到基线文件");

    const corrupt = fixture({ "shared/types.ts": "export {}\n" }, baseline());
    writeFileSync(corrupt.baselinePath, "{");
    const corruptRun = run(corrupt.root, corrupt.baselinePath);
    expect(corruptRun.status).toBe(1);
    expect(corruptRun.stderr).toContain("baseline: 基线不是合法 JSON");

    const raised = fixture({ "shared/types.ts": "export {}\n" }, baseline({ maxFileLines: 900 }));
    const raisedRun = run(raised.root, raised.baselinePath);
    expect(raisedRun.status).toBe(1);
    expect(raisedRun.stderr).toContain("maxFileLines 必须为 800");

    const lowCap = fixture({ "server/big.ts": lines(801) }, baseline({ over800: { "server/big.ts": 800 } }));
    const lowCapRun = run(lowCap.root, lowCap.baselinePath);
    expect(lowCapRun.status).toBe(1);
    expect(lowCapRun.stderr).toContain("over800 的每一项必须是大于 800 的整数");
  });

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

function fixture(files: Record<string, string>, document: ArchitectureBaseline) {
  const root = mkdtempSync(path.join(tmpdir(), "folio-arch-"));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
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

function baseline(patch: {
  cycles?: string[][];
  crossLayerEdges?: Partial<Record<"domainToPaseo" | "domainToApiPresent" | "serviceToRouteModule" | "paseoToDomain", string[]>>;
  over800?: Record<string, number>;
  maxFileLines?: number;
} = {}): ArchitectureBaseline {
  return {
    version: 1,
    baseCommit: "0".repeat(40),
    maxFileLines: patch.maxFileLines ?? 800,
    cycles: patch.cycles ?? [],
    crossLayerEdges: {
      domainToPaseo: [],
      domainToApiPresent: [],
      serviceToRouteModule: [],
      paseoToDomain: [],
      ...patch.crossLayerEdges,
    },
    over800: patch.over800 ?? {},
  };
}
