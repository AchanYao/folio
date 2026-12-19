import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const tscBin = path.join(root, "node_modules", "typescript", "bin", "tsc");

function runTsc(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [tscBin, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function normalizePosix(p: string) {
  return p.replace(/\\/g, "/");
}

function createIsolatedCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "folio-typecheck-gate-"));
  const items = [
    "package.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "vite.config.ts",
    "vitest.config.ts",
    "client",
    "server",
    "shared",
    "cli",
    "tests",
  ];
  for (const item of items) {
    const src = path.join(root, item);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dir, item), { recursive: true });
    }
  }
  fs.symlinkSync(
    path.join(root, "node_modules"),
    path.join(dir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  return dir;
}

describe("container typecheck gate", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs typecheck:build before build and prune in Dockerfile without copying tests or tsconfig.build.json to runtime", () => {
    const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
    const stages = dockerfile.split(/^FROM\s+/m).slice(1);
    expect(stages.length).toBe(2);

    const [buildStage, runtimeStage] = stages;
    expect(buildStage).toMatch(/^RUN npm ci$/m);
    expect(buildStage).not.toMatch(/--registry=|registry\.npmmirror/i);

    const buildRunLine = buildStage
      .split(/\r?\n/)
      .find((line) => line.startsWith("RUN ") && line.includes("npm run build"));
    expect(buildRunLine).toBeDefined();
    expect(buildRunLine).toContain("npm run typecheck:build");
    expect(buildRunLine).toContain("npm prune --omit=dev");
    expect(buildRunLine!.indexOf("npm run typecheck:build")).toBeLessThan(
      buildRunLine!.indexOf("npm run build"),
    );
    expect(buildRunLine!.indexOf("npm run build")).toBeLessThan(
      buildRunLine!.indexOf("npm prune --omit=dev"),
    );

    expect(runtimeStage).not.toMatch(/\/app\/tests\b/);
    expect(runtimeStage).not.toMatch(/tsconfig\.build\.json/);
    expect(runtimeStage).toMatch(/COPY --from=build \/app\/tsconfig\.json \.\/$/m);
  });

  it("adds typecheck:build script without altering build, typecheck, or check contracts", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["typecheck:build"]).toBe("tsc -p tsconfig.build.json --noEmit");
    expect(pkg.scripts.build).toBe("vite build");
    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
    expect(pkg.scripts.check).toBe(
      "npm run check:arch && npm run typecheck && npm run lint && npm run test && npm run build",
    );
  });

  it("scopes tsconfig.build.json to runtime/build sources and excludes tests and vitest.config.ts", { timeout: 60_000 }, () => {
    const rawConfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.build.json"), "utf8")) as {
      extends?: string;
      compilerOptions?: Record<string, unknown>;
      include?: string[];
    };
    expect(rawConfig.extends).toBe("./tsconfig.json");
    expect(rawConfig.compilerOptions?.baseUrl).toBeUndefined();
    expect(rawConfig.include).toEqual(["client", "server", "shared", "cli", "vite.config.ts"]);

    const showResult = runTsc(root, ["-p", "tsconfig.build.json", "--showConfig"]);
    expect(showResult.status, showResult.stderr || showResult.stdout).toBe(0);
    const shown = JSON.parse(showResult.stdout) as {
      compilerOptions: Record<string, unknown>;
      files: string[];
    };
    expect(shown.compilerOptions.baseUrl).toBeUndefined();
    expect(shown.compilerOptions.noEmit).toBe(true);
    expect(shown.compilerOptions.strict).toBe(true);

    const listResult = runTsc(root, ["-p", "tsconfig.build.json", "--listFilesOnly"]);
    expect(listResult.status, listResult.stderr || listResult.stdout).toBe(0);
    const rootPosix = normalizePosix(root);
    const projectFiles = listResult.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(normalizePosix)
      .filter((file) => file.startsWith(`${rootPosix}/`) && !file.includes("/node_modules/"))
      .map((file) => file.slice(rootPosix.length + 1));

    expect(projectFiles.some((f) => f.startsWith("client/"))).toBe(true);
    expect(projectFiles.some((f) => f.startsWith("server/"))).toBe(true);
    expect(projectFiles.some((f) => f.startsWith("shared/"))).toBe(true);
    expect(projectFiles.some((f) => f.startsWith("cli/"))).toBe(true);
    expect(projectFiles).toContain("vite.config.ts");
    expect(projectFiles.some((f) => f.startsWith("tests/"))).toBe(false);
    expect(projectFiles).not.toContain("vitest.config.ts");
  });

  it("passes on clean tree, blocks server/shared/client/cli type errors, and ignores tests-only errors", { timeout: 120_000 }, () => {
    const dir = createIsolatedCopy();
    tempDirs.push(dir);

    const clean = runTsc(dir, ["-p", "tsconfig.build.json", "--noEmit"]);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);

    const runtimeProbes: Array<{ relPath: string; content: string; code: string }> = [
      {
        relPath: "server/__typecheck_gate_probe.ts",
        content: [
          "import type { PaseoBridge } from \"./paseo/bridge.js\";",
          "export function verifyRemovedMethod(bridge: PaseoBridge) {",
          "  return bridge.redactAgentMissingProbe();",
          "}",
          "",
        ].join("\n"),
        code: "TS2339",
      },
      {
        relPath: "shared/__typecheck_gate_probe.ts",
        content: [
          "export function acceptNumber(value: number) {",
          "  return value;",
          "}",
          "export const brokenSharedCall = acceptNumber(\"not-a-number\");",
          "",
        ].join("\n"),
        code: "TS2345",
      },
      {
        relPath: "client/src/__typecheck_gate_probe.tsx",
        content: [
          "export function ClientProbe(props: { count: number }) {",
          "  return <span>{props.count}</span>;",
          "}",
          "export const brokenClientNode = <ClientProbe count=\"bad\" />;",
          "",
        ].join("\n"),
        code: "TS2322",
      },
      {
        relPath: "cli/__typecheck_gate_probe.ts",
        content: [
          "export const brokenCliValue: number = \"bad\";",
          "",
        ].join("\n"),
        code: "TS2322",
      },
    ];

    for (const probe of runtimeProbes) {
      fs.writeFileSync(path.join(dir, probe.relPath), probe.content, "utf8");
    }

    const withRuntimeErrors = runTsc(dir, ["-p", "tsconfig.build.json", "--noEmit"]);
    const runtimeOutput = withRuntimeErrors.stdout + withRuntimeErrors.stderr;
    expect(withRuntimeErrors.status).not.toBe(0);
    for (const probe of runtimeProbes) {
      expect(runtimeOutput).toMatch(new RegExp(`${probe.relPath}.*error ${probe.code}:`));
    }

    for (const probe of runtimeProbes) {
      fs.rmSync(path.join(dir, probe.relPath), { force: true });
    }

    const testProbe = "tests/__typecheck_gate_probe.ts";
    fs.writeFileSync(
      path.join(dir, testProbe),
      "export const brokenTestFixture: number = \"stale-fixture\";\n",
      "utf8",
    );

    const buildWithTestError = runTsc(dir, ["-p", "tsconfig.build.json", "--noEmit"]);
    expect(buildWithTestError.status, buildWithTestError.stdout + buildWithTestError.stderr).toBe(0);

    const fullWithTestError = runTsc(dir, ["-p", "tsconfig.json", "--noEmit"]);
    const fullOutput = fullWithTestError.stdout + fullWithTestError.stderr;
    expect(fullWithTestError.status).not.toBe(0);
    expect(fullOutput).toMatch(/tests\/__typecheck_gate_probe\.ts.*error TS2322:/);
  });
});
