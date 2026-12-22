import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

const exec = promisify(execFile);
const unsupportedPlatform = process.platform !== "darwin" && process.platform !== "linux";
const posixTest = test.skipIf(unsupportedPlatform);
const source = path.resolve(import.meta.dirname, "..");
const shell = process.env.PATH ?? "";

let root: string;
let cwd: string;
let installDir: string;
let binDir: string;
let archiveBytes: Buffer;
let server: Server | undefined;
let baseUrl: string;
let requests: Array<{ method: string; url: string }>;
let latestMode: "tag" | "no-release" | "error";

beforeEach(async () => {
  if (unsupportedPlatform) return;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-install-release-")));
  cwd = path.join(root, "outside");
  installDir = path.join(root, "install");
  binDir = path.join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(binDir);

  const stageDir = path.join(root, "snapshot");
  mkdirSync(path.join(stageDir, "cli"), { recursive: true });
  writeFileSync(path.join(stageDir, "package.json"), JSON.stringify({ name: "folio", version: "0.2.0" }));
  writeFileSync(path.join(stageDir, "package-lock.json"), "{}");
  writeFileSync(path.join(stageDir, "cli", "folio"), "#!/bin/sh\necho folio-fixture\n", { mode: 0o755 });
  const archivePath = path.join(root, "fixture.tar.gz");
  await exec("tar", ["-czf", archivePath, "-C", root, "snapshot"]);
  archiveBytes = readFileSync(archivePath);

  requests = [];
  latestMode = "tag";
  server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    requests.push({ method, url });
    if (url === "/AchanYao/folio/releases/latest") {
      if (latestMode === "tag") {
        res.writeHead(302, { Location: `${baseUrl}/AchanYao/folio/releases/tag/v0.2.0` });
        res.end();
        return;
      }
      if (latestMode === "no-release") {
        res.writeHead(302, { Location: `${baseUrl}/AchanYao/folio/releases` });
        res.end();
        return;
      }
      res.writeHead(404).end();
      return;
    }
    if (url === "/AchanYao/folio/releases/tag/v0.2.0" || url === "/AchanYao/folio/releases") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end();
      return;
    }
    if (
      url === "/AchanYao/folio/archive/refs/tags/v0.2.0.tar.gz"
      || url === "/AchanYao/folio/archive/refs/heads/main.tar.gz"
      || url === "/AchanYao/folio/archive/refs/heads/custom.tar.gz"
    ) {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(method === "HEAD" ? undefined : archiveBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => {
    server!.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind fixture server");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

function fixtureEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const fakeBin = path.join(root, "fake-tools");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    path.join(fakeBin, "npm"),
    '#!/bin/sh\nif [ "$1" = run ]; then mkdir -p dist/client && printf fixture > dist/client/index.html; fi\n',
    { mode: 0o755 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    PATH: `${fakeBin}:${shell}`,
    NODE_PATH: path.join(source, "node_modules"),
    FOLIO_INSTALL_DIR: installDir,
    FOLIO_BIN_DIR: binDir,
    FOLIO_GITHUB_BASE_URL: baseUrl,
    FOLIO_SKIP_PASEO_SETUP: "1",
  };
  delete env.FOLIO_SOURCE_DIR;
  delete env.FOLIO_ARCHIVE_URL;
  delete env.FOLIO_VERSION;
  delete env.FOLIO_REF;
  delete env.FOLIO_RELEASES_LATEST_URL;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

async function runInstaller(extra: Record<string, string | undefined> = {}) {
  try {
    return {
      code: 0,
      ...await exec("bash", [path.join(source, "scripts/install.sh")], { cwd, env: fixtureEnv(extra), timeout: 60_000 }),
    };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

posixTest("defaults to the latest GitHub release redirect when available", async () => {
  latestMode = "tag";
  const result = await runInstaller();
  expect(result.code, result.stderr).toBe(0);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/tags/v0.2.0.tar.gz")).toBe(true);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/heads/main.tar.gz")).toBe(false);
});

posixTest("falls back to main when the repository has no published release yet", async () => {
  latestMode = "no-release";
  const result = await runInstaller();
  expect(result.code, result.stderr).toBe(0);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/heads/main.tar.gz")).toBe(true);

  requests = [];
  latestMode = "error";
  const second = await runInstaller();
  expect(second.code, second.stderr).toBe(0);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/heads/main.tar.gz")).toBe(true);
});

posixTest("supports FOLIO_VERSION (with or without v), rejects invalid values, and never falls back on missing tag", async () => {
  const withoutV = await runInstaller({ FOLIO_VERSION: "0.2.0" });
  expect(withoutV.code, withoutV.stderr).toBe(0);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/tags/v0.2.0.tar.gz")).toBe(true);
  expect(requests.some((r) => r.url === "/AchanYao/folio/releases/latest")).toBe(false);

  requests = [];
  const invalid = await runInstaller({ FOLIO_VERSION: "../bad" });
  expect(invalid.code).toBe(1);
  expect(invalid.stderr).toContain("Invalid FOLIO_VERSION");
  expect(requests).toHaveLength(0);

  requests = [];
  const missing = await runInstaller({ FOLIO_VERSION: "9.9.9" });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("9.9.9");
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/tags/v9.9.9.tar.gz")).toBe(true);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/heads/main.tar.gz")).toBe(false);
});

posixTest("honors FOLIO_REF over latest release lookup", async () => {
  latestMode = "tag";
  const result = await runInstaller({ FOLIO_REF: "custom" });
  expect(result.code, result.stderr).toBe(0);
  expect(requests.some((r) => r.url === "/AchanYao/folio/archive/refs/heads/custom.tar.gz")).toBe(true);
  expect(requests.some((r) => r.url === "/AchanYao/folio/releases/latest")).toBe(false);
});
