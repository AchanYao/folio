import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { isolateInstallEnv } from "./install-isolated-env.js";

const exec = promisify(execFile);
const unsupportedPlatform = process.platform !== "darwin" && process.platform !== "linux";
const posixTest = test.skipIf(unsupportedPlatform);
const source = path.resolve(import.meta.dirname, "..");
const packageVersion = (JSON.parse(readFileSync(path.join(source, "package.json"), "utf8")) as { version: string }).version;

let root: string;
let cwd: string;
let installDir: string;
let binDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-install-thin-")));
  cwd = path.join(root, "outside");
  installDir = path.join(root, "install");
  binDir = path.join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(binDir);
  env = isolateInstallEnv(process.env, {
    HOME: root,
    PATH: process.env.PATH ?? "",
    FOLIO_INSTALL_DIR: installDir,
    FOLIO_BIN_DIR: binDir,
    FOLIO_SOURCE_DIR: source,
    FOLIO_CLI_ONLY: "1",
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(file: string, args: string[] = [], customEnv: NodeJS.ProcessEnv = env) {
  try {
    return { code: 0, ...await exec(file, args, { cwd, env: customEnv, timeout: 60_000 }) };
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    return { code: result.code ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
}

function makeNoNpmPath(): string {
  const noNpmBin = path.join(root, "no-npm-bin");
  mkdirSync(noNpmBin, { recursive: true });
  symlinkSync(process.execPath, path.join(noNpmBin, "node"));
  for (const tool of ["bash", "dirname", "pwd", "readlink", "mkdir", "mktemp", "cp", "rm", "chmod", "ln", "tar", "grep", "uname", "cat"]) {
    const found = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((dir) => path.join(dir, tool))
      .find((candidate) => existsSync(candidate));
    if (found) symlinkSync(found, path.join(noNpmBin, tool));
  }
  return noNpmBin;
}

posixTest("installs only the 3 thin CLI files without requiring npm and skips Paseo even when FOLIO_INSTALL_PASEO=1", async () => {
  const noNpmPath = makeNoNpmPath();
  const customEnv = { ...env, PATH: noNpmPath, FOLIO_INSTALL_PASEO: "1" };

  const install = await run("bash", [path.join(source, "scripts", "install.sh")], customEnv);
  expect(install.code, install.stderr).toBe(0);
  expect(install.stdout).toContain("CLI-only mode");
  expect(install.stdout).toContain("Paseo installation check was skipped");

  const releaseDir = realpathSync(path.join(installDir, "app"));
  expect(readdirSync(releaseDir).sort()).toEqual(["cli", "package.json"]);
  expect(readdirSync(path.join(releaseDir, "cli")).sort()).toEqual(["folio", "folio.mjs"]);
  expect(existsSync(path.join(releaseDir, "node_modules"))).toBe(false);
  expect(existsSync(path.join(releaseDir, "server"))).toBe(false);

  const folio = path.join(binDir, "folio");
  const version = await run(folio, ["--version"], customEnv);
  expect(version.code, version.stderr).toBe(0);
  expect(version.stdout.trim()).toBe(packageVersion);

  const toolHelp = await run(folio, ["tool", "--help"], customEnv);
  expect(toolHelp.code, toolHelp.stderr).toBe(0);

  const attachHelp = await run(folio, ["attachment", "--help"], customEnv);
  expect(attachHelp.code, attachHelp.stderr).toBe(0);

  const start = await run(folio, ["start"], customEnv);
  expect(start.code).toBe(1);
  expect(start.stderr).toContain("FOLIO_CLI_ONLY=1");
  expect(start.stderr).toContain("完整安装");
});

posixTest("extracts both 1-level and 0-level archives in FOLIO_CLI_ONLY=1 mode", async () => {
  for (const mode of ["prefixed", "flat"] as const) {
    const stage = path.join(root, `stage-${mode}`);
    mkdirSync(path.join(stage, "cli", "dist"), { recursive: true });
    cpSync(path.join(source, "package.json"), path.join(stage, "package.json"));
    cpSync(path.join(source, "cli", "folio"), path.join(stage, "cli", "folio"));
    cpSync(path.join(source, "cli", "dist", "folio-thin.mjs"), path.join(stage, "cli", "dist", "folio-thin.mjs"));
    writeFileSync(path.join(stage, "README.md"), "ignored in thin release\n");

    const archive = path.join(root, `folio-${mode}.tar.gz`);
    if (mode === "prefixed") {
      await exec("tar", ["-czf", archive, "-C", root, `stage-${mode}`]);
    } else {
      await exec("tar", ["-czf", archive, "-C", stage, "."]);
    }

    const res = await run("bash", [path.join(source, "scripts", "install.sh")], {
      ...env,
      FOLIO_SOURCE_DIR: archive,
    });
    expect(res.code, res.stderr).toBe(0);
    const releaseDir = realpathSync(path.join(installDir, "app"));
    expect(readdirSync(releaseDir).sort()).toEqual(["cli", "package.json"]);
    expect(readdirSync(path.join(releaseDir, "cli")).sort()).toEqual(["folio", "folio.mjs"]);
  }
});

posixTest("fails cleanly and removes staged release when cli/dist/folio-thin.mjs is missing", async () => {
  const brokenSource = path.join(root, "broken-source");
  mkdirSync(path.join(brokenSource, "cli"), { recursive: true });
  cpSync(path.join(source, "package.json"), path.join(brokenSource, "package.json"));
  cpSync(path.join(source, "cli", "folio"), path.join(brokenSource, "cli", "folio"));

  const res = await run("bash", [path.join(source, "scripts", "install.sh")], {
    ...env,
    FOLIO_SOURCE_DIR: brokenSource,
  });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("cli/dist/folio-thin.mjs");
  expect(existsSync(path.join(installDir, "app"))).toBe(false);
  expect(readdirSync(installDir).filter((name) => name.startsWith("release.") || name.startsWith(".extract."))).toEqual([]);
});

posixTest("treats only exact FOLIO_CLI_ONLY=1 as thin mode and preserves third-party folioctl symlinks", async () => {
  const thirdPartyTarget = path.join(cwd, "manual-folioctl");
  writeFileSync(thirdPartyTarget, "#!/bin/sh\necho manual\n", { mode: 0o755 });
  const legacyLink = path.join(binDir, "folioctl");
  symlinkSync(thirdPartyTarget, legacyLink);
  const firstInode = lstatSync(legacyLink).ino;

  const thinRes = await run("bash", [path.join(source, "scripts", "install.sh")]);
  expect(thinRes.code, thinRes.stderr).toBe(0);
  expect(lstatSync(legacyLink).ino).toBe(firstInode);
  expect(readlinkSync(legacyLink)).toBe(thirdPartyTarget);

  // FOLIO_CLI_ONLY=0 must fall back to full install (requires npm).
  const noNpmPath = makeNoNpmPath();
  const fullWithoutNpm = await run("bash", [path.join(source, "scripts", "install.sh")], {
    ...env,
    PATH: noNpmPath,
    FOLIO_CLI_ONLY: "0",
  });
  expect(fullWithoutNpm.code).toBe(1);
  expect(fullWithoutNpm.stderr).toContain("npm");
});

posixTest("supports switching bidirectionally between thin and full installs in the same directory", async () => {
  // 1. Thin install
  const firstThin = await run("bash", [path.join(source, "scripts", "install.sh")]);
  expect(firstThin.code, firstThin.stderr).toBe(0);
  const thinRelease = realpathSync(path.join(installDir, "app"));
  expect(readdirSync(thinRelease).sort()).toEqual(["cli", "package.json"]);

  // 2. Full install (fixture npm)
  const fakeBin = path.join(root, "fake-tools");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    path.join(fakeBin, "npm"),
    '#!/bin/sh\nif [ "$1" = run ]; then mkdir -p dist/client && printf fixture > dist/client/index.html; fi\n',
    { mode: 0o755 },
  );
  const fullEnv = {
    ...env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    NODE_PATH: path.join(source, "node_modules"),
    FOLIO_CLI_ONLY: "0",
    FOLIO_SKIP_PASEO_SETUP: "1",
  };
  const fullRes = await run("bash", [path.join(source, "scripts", "install.sh")], fullEnv);
  expect(fullRes.code, fullRes.stderr).toBe(0);
  const fullRelease = realpathSync(path.join(installDir, "app"));
  expect(fullRelease).not.toBe(thinRelease);
  expect(existsSync(path.join(fullRelease, "server"))).toBe(true);
  expect(existsSync(path.join(fullRelease, "dist", "client", "index.html"))).toBe(true);

  // 3. Switch back to thin install
  const secondThin = await run("bash", [path.join(source, "scripts", "install.sh")]);
  expect(secondThin.code, secondThin.stderr).toBe(0);
  const secondThinRelease = realpathSync(path.join(installDir, "app"));
  expect(secondThinRelease).not.toBe(fullRelease);
  expect(readdirSync(secondThinRelease).sort()).toEqual(["cli", "package.json"]);

  // Old releases are retained safely
  rmSync(fakeBin, { recursive: true, force: true });
  expect(existsSync(fullRelease)).toBe(true);
});
