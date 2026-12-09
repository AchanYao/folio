import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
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
let install: string;
let bin: string;
let env: NodeJS.ProcessEnv;
let stopRequired: boolean;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-install-")));
  cwd = path.join(root, "outside");
  install = path.join(root, "app #1");
  bin = path.join(root, "commands #1");
  mkdirSync(cwd);
  mkdirSync(bin);
  stopRequired = false;
  env = { ...process.env, HOME: root, PATH: shell, FOLIO_SOURCE_DIR: source, FOLIO_INSTALL_DIR: install,
    FOLIO_BIN_DIR: bin, DESK_DATA_DIR: path.join(root, "private-site"), DESK_BIND: "127.0.0.1", DESK_DEMO: "0",
    FOLIO_SKIP_PASEO_SETUP: "1" };
});

afterEach(async () => {
  try {
    if (stopRequired) await run(path.join(bin, "folio"), ["stop"], 20_000);
  } finally {
    // Releases retain their own production builds and dependency trees.
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

async function run(file: string, args: string[] = [], timeout = 90_000) {
  try {
    return { code: 0, ...await exec(file, args, { cwd, env, timeout }) };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

posixTest("refuses unmanaged commands in the target directory without replacing or executing them", async () => {
  const marker = path.join(cwd, "ran-unknown");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  const conflict = path.join(bin, "folio");
  writeFileSync(conflict, program, { mode: 0o755 });
  const collision = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(collision.code).toBe(1);
  expect(collision.stderr).toContain(conflict);
  expect(collision.stderr).toContain("FOLIO_BIN_DIR");
  expect(readFileSync(conflict, "utf8")).toBe(program);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(path.join(install, "app"))).toBe(false);
  rmSync(conflict);
  symlinkSync(path.join(root, "missing-other-program"), conflict);
  const refused = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(conflict);
  expect(readlinkSync(conflict)).toBe(path.join(root, "missing-other-program"));
});

posixTest.each(["relative # directory", "-"])("resolves the literal PATH entry %j from the caller's directory", async (entry) => {
  const dir = path.join(cwd, entry);
  mkdirSync(dir);
  const external = path.join(dir, "folio");
  const program = Buffer.from('#!/bin/sh\ntouch ran-unknown\n');
  writeFileSync(external, program, { mode: 0o755 });
  const previous = path.join(root, "previous directory");
  mkdirSync(previous);
  writeFileSync(path.join(previous, "folio"), program, { mode: 0o755 });
  env.OLDPWD = previous;
  env.PATH = `${entry}:${shell}`;

  const lookup = await run("bash", ["--noprofile", "--norc", "-c", "type -P folio"]);
  expect(lookup.code, lookup.stderr).toBe(0);
  expect(lookup.stdout.trim()).toBe(`${entry}/folio`);

  const result = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain(`another folio is on PATH: ${external}\n`);
  expect(result.stderr).toContain(`First executable folio on this PATH: ${external}\n`);
  expect(result.stderr).not.toContain(previous);
  expect(result.stderr).toContain("FOLIO_BIN_DIR");
  expect(result.stdout).toContain(path.join(bin, "folio"));
  expect(result.stdout).not.toContain("export PATH=");
  expect(readFileSync(external)).toEqual(program);
  expect(readFileSync(path.join(previous, "folio"))).toEqual(program);
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
}, 120_000);

posixTest("installs alongside a PATH conflict and upgrades while preserving a running site", async () => {
  const external = path.join(cwd, "folio");
  const externalRetired = path.join(cwd, "folioctl");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  writeFileSync(external, program, { mode: 0o755 });
  writeFileSync(externalRetired, program, { mode: 0o755 });
  const profile = path.join(root, ".zshrc");
  writeFileSync(profile, "# keep this profile\n");
  // An empty leading PATH entry searches the non-source working directory.
  env.PATH = `:${shell}`;
  const lookup = await run("bash", ["--noprofile", "--norc", "-c", "type -P folio"]);
  expect(lookup.code, lookup.stderr).toBe(0);
  expect(path.resolve(cwd, lookup.stdout.trim())).toBe(external);
  const args = [path.join(source, "scripts/install.sh")];
  const first = await run("bash", args);
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain("Paseo installation check was skipped.");
  const command = path.join(bin, "folio");
  expect(first.stdout + first.stderr).toContain(external);
  expect(first.stdout).toContain(command);
  expect(first.stdout + first.stderr).toContain("FOLIO_BIN_DIR");
  expect(first.stdout).not.toContain("export PATH=");
  expect(readFileSync(external, "utf8")).toBe(program);
  expect(readFileSync(profile, "utf8")).toBe("# keep this profile\n");
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
  expect((await run(command, ["--help"])).stdout).toContain("folio attachment upload");
  expect((await run(command, ["attachment", "--help"])).stdout).toContain("folio attachment download");
  expect(first.stdout).not.toContain("folioctl");
  expect(readdirSync(bin)).toEqual(["folio"]);

  const payload = "installed-client-fixture";
  writeFileSync(path.join(cwd, "upload #1.txt"), payload);
  const remote = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer isolated-install-fixture") {
      res.writeHead(401).end();
    } else if (req.method === "POST") {
      req.resume();
      req.on("end", () => res.writeHead(201).end(JSON.stringify({ attachment: {
        id: "att_fixture", filename: "upload #1.txt", sizeBytes: payload.length, sha256: "abc",
      } })));
    } else {
      res.writeHead(200, { "content-length": payload.length }).end(payload);
    }
  }).listen(0, "127.0.0.1");
  try {
    await once(remote, "listening");
    const address = remote.address();
    if (!address || typeof address === "string") throw new Error("attachment fixture did not bind");
    Object.assign(env, { FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`, FOLIO_TOKEN: "isolated-install-fixture",
      FOLIO_TASK_ID: "tsk_fixture" });
    const upload = await run(command, ["attachment", "upload", "tsk_fixture", "upload #1.txt"]);
    expect(upload.code, upload.stderr).toBe(0);
    expect(JSON.parse(upload.stdout)).toMatchObject({ attachment: { id: "att_fixture", sizeBytes: payload.length } });
    const downloaded = await run(command, ["attachment", "download", "tsk_fixture", "att_fixture", "-o", "-"]);
    expect(downloaded.code, downloaded.stderr).toBe(0);
    expect(downloaded.stdout).toBe(payload);
    expect(existsSync(env.DESK_DATA_DIR!)).toBe(false);
  } finally {
    remote.close();
    await once(remote, "close");
  }

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("fixture port unavailable");
  probe.close();
  await once(probe, "close");
  const port = String(address.port);
  const origin = `http://127.0.0.1:${port}`;
  stopRequired = true;
  const start = await run(command, ["start", "--port", port]);
  expect(start.code, start.stderr).toBe(0);
  expect(await (await fetch(`${origin}/api/auth/me`)).json()).toMatchObject({ authRequired: false });
  const passfile = path.join(env.DESK_DATA_DIR!, "owner-passphrase.txt");
  expect(existsSync(passfile)).toBe(false);
  const passphrase = "isolated installer passphrase";
  const set = spawnSync(command, ["passphrase", "set", "--stdin"], { cwd, env, input: `${passphrase}\n`, encoding: "utf8" });
  expect(set.status, set.stderr).toBe(0);
  const initial = await run(command, ["status"]);
  expect(initial.code).toBe(0);
  const current = path.join(install, "app");
  const release = readlinkSync(current);
  const legacy = path.join(bin, "folioctl");
  const legacyTarget = path.join(current, "cli", "folioctl");
  writeFileSync(path.join(release, "cli", "folioctl"), program, { mode: 0o755 });
  symlinkSync(legacyTarget, legacy);
  const failBin = path.join(root, "broken commands");
  mkdirSync(failBin);
  writeFileSync(path.join(failBin, "npm"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  env.PATH = `${failBin}:${shell}`;
  const failed = await run("bash", args);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("Build failed");
  expect(readlinkSync(current)).toBe(release);
  expect(readlinkSync(legacy)).toBe(legacyTarget);
  // A different spelling of the managed directory is not an external install.
  const alias = path.join(cwd, "bin alias");
  symlinkSync(bin, alias);
  env.PATH = `bin alias::${shell}`;
  const upgrade = await run("bash", args);
  expect(upgrade.code, upgrade.stderr).toBe(0);
  expect(upgrade.stderr).toContain(`another folio is on PATH: ${external}\n`);
  expect(readlinkSync(current)).not.toBe(release);
  expect(readdirSync(bin)).toEqual(["folio"]);
  expect(existsSync(path.join(release, "cli", "folioctl"))).toBe(true);
  const active = readlinkSync(current);
  const repeat = await run("bash", args);
  expect(repeat.code, repeat.stderr).toBe(0);
  expect(readlinkSync(current)).not.toBe(active);
  expect(readdirSync(bin)).toEqual(["folio"]);
  expect((await run(command, ["status"])).stdout).toBe(initial.stdout);
  expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ ok: true });
  expect((await run(command, ["stop"])).code).toBe(0);
  expect((await run(command, ["start", "--port", port])).code).toBe(0);
  expect(existsSync(passfile)).toBe(false);
  expect((await fetch(`${origin}/api/auth/me`)).status).toBe(401);
  expect((await fetch(`${origin}/api/auth/login`, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ passphrase }),
  })).status).toBe(200);
  expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ ok: true });
  expect((await run(command, ["stop"])).code).toBe(0);
  stopRequired = false;
  expect(readFileSync(externalRetired, "utf8")).toBe(program);
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
}, 120_000);

function useFixtureBuild() {
  // Isolate the installer decision from npm/network; the running-site test
  // above exercises the real build, publication, and restart.
  const fakeBin = path.join(root, "fixture tools");
  mkdirSync(fakeBin);
  writeFileSync(path.join(fakeBin, "npm"), '#!/bin/sh\nif [ "$1" = run ]; then mkdir -p dist/client && printf fixture > dist/client/index.html; fi\n', { mode: 0o755 });
  env.PATH = `${fakeBin}:${shell}`;
  env.NODE_PATH = path.join(source, "node_modules");
}

test.skipIf(unsupportedPlatform || process.getuid?.() === 0)("keeps the previous commands usable when deleting the managed legacy link is denied", async () => {
  useFixtureBuild();
  const app = path.join(install, "app");
  const previous = path.join(install, "release.old");
  mkdirSync(path.join(previous, "cli"), { recursive: true });
  symlinkSync(previous, app);
  for (const name of ["folio", "folioctl"]) {
    writeFileSync(path.join(previous, "cli", name), `#!/bin/sh\nprintf 'previous ${name}\\n'\n`, { mode: 0o755 });
    symlinkSync(path.join(app, "cli", name), path.join(bin, name));
  }
  const legacy = path.join(bin, "folioctl");
  const args = [path.join(source, "scripts/install.sh")];
  chmodSync(bin, 0o500);
  try {
    const failed = await run("bash", args);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/EACCES|EPERM/);
    expect(failed.stderr).toContain(legacy);
    expect(readlinkSync(app)).toBe(previous);
    expect(readlinkSync(legacy)).toBe(path.join(app, "cli", "folioctl"));
    expect(await run(legacy)).toMatchObject({ code: 0, stdout: "previous folioctl\n" });
    expect(await run(path.join(bin, "folio"))).toMatchObject({ code: 0, stdout: "previous folio\n" });
  } finally {
    chmodSync(bin, 0o700);
  }

  const retry = await run("bash", args);
  expect(retry.code, retry.stderr).toBe(0);
  expect(readlinkSync(app)).not.toBe(previous);
  expect(readdirSync(bin)).toEqual(["folio"]);
});

posixTest.each(["file", "symlink", "directory", "nearly matching symlink"])("keeps third-party folioctl %s during installation and upgrade", async (kind) => {
  useFixtureBuild();
  const legacy = path.join(bin, "folioctl");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  const other = path.join(cwd, "unrelated-folioctl");
  writeFileSync(other, program, { mode: 0o755 });
  const target = kind === "nearly matching symlink" ? `${path.join(install, "app/cli/folioctl")}\n` : other;
  if (kind === "file") writeFileSync(legacy, program, { mode: 0o755 });
  else if (kind === "directory") mkdirSync(legacy);
  else symlinkSync(target, legacy);
  const firstInode = lstatSync(legacy).ino;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run("bash", [path.join(source, "scripts/install.sh")]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("folioctl");
    expect(lstatSync(legacy).ino).toBe(firstInode);
    if (kind === "file") expect(readFileSync(legacy, "utf8")).toBe(program);
    else if (kind === "directory") expect(lstatSync(legacy).isDirectory()).toBe(true);
    else expect(readlinkSync(legacy)).toBe(target);
    expect(readFileSync(other, "utf8")).toBe(program);
    expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
  }
}, 25_000);

posixTest("skips Paseo setup when asked, even if installation was also requested", async () => {
  const { log } = usePaseoNpm();
  env.FOLIO_SKIP_PASEO_SETUP = "1";
  env.FOLIO_INSTALL_PASEO = "1";
  env.FOLIO_TOKEN = "leak-token";
  const result = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("Paseo installation check was skipped.");
  expect(readNpmLog(log)).not.toMatch(/^(?:prefix|install) /m);
  expect((await run(path.join(bin, "folio"), ["--help"])).code).toBe(0);
}, 90_000);

posixTest("leaves an existing Paseo executable unchanged", async () => {
  const { log } = usePaseoNpm();
  const marker = path.join(root, "paseo-was-executed");
  const commandDir = path.join(root, "existing-bin");
  const binary = path.join(commandDir, "paseo");
  mkdirSync(commandDir);
  writeFileSync(binary, `#!/bin/sh\ntouch ${shellQuote(marker)}\n`, { mode: 0o755 });
  env.PATH = `${commandDir}:${env.PATH}`;
  delete env.FOLIO_SKIP_PASEO_SETUP;
  env.FOLIO_INSTALL_PASEO = "1";
  const result = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("left it unchanged");
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(binary, "utf8")).toContain("paseo-was-executed");
  expect(readNpmLog(log)).not.toMatch(/^prefix /m);
}, 90_000);

posixTest("does not treat piped yes as consent when there is no terminal", async () => {
  const { log } = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  const result = await runInstaller({ mode: "setsid", stdin: "y\n" });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("no terminal");
  expect(result.stdout).toContain("FOLIO_INSTALL_PASEO=1");
  expect(result.stdout).not.toContain("leak-token");
  expect(readNpmLog(log)).not.toMatch(/^install /m);
  expect((await run(path.join(bin, "folio"), ["--help"])).code).toBe(0);
}, 90_000);

posixTest("asks on the terminal and installs only for yes", async () => {
  const declined = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  const refused = await runInstaller({ mode: "pty", answer: "n\n", stdin: "y\n" });
  expect(refused.code, refused.stderr).toBe(0);
  expect(refused.stdout).toContain("[y/N]");
  expect(refused.stdout).toContain("was not installed");
  expect(readNpmLog(declined.log)).not.toMatch(/^install /m);

  const accepted = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  const installed = await runInstaller({ mode: "pty", answer: "y\n", umask: "027" });
  expect(installed.code, installed.stderr).toBe(0);
  expect(installed.stdout).toContain("Installed the official Paseo CLI");
  expect(installed.stdout).toContain(accepted.prefixBin);
  expect(existsSync(path.join(accepted.prefix, "bin", "paseo"))).toBe(true);
  expect(readNpmLog(accepted.log)).toContain("0027");
  expect(readNpmLog(accepted.log)).not.toContain("leaked");
  expect(installed.stdout).not.toContain("private-npm-diagnostic-fixture");
}, 120_000);

posixTest("keeps Folio usable when Paseo detection or installation fails", async () => {
  const traced = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  mkdirSync(path.join(root, ".paseo"), { recursive: true });
  writeFileSync(path.join(root, ".paseo", "paseo.pid"), "{");
  const detect = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(detect.code).toBe(1);
  expect(detect.stderr).toContain("paseo-detect");
  expect(detect.stdout + detect.stderr).toContain("Paseo installation check did not complete");
  expect(readNpmLog(traced.log)).not.toMatch(/^install /m);
  expect((await run(path.join(bin, "folio"), ["--help"])).code).toBe(0);

  rmSync(path.join(root, ".paseo"), { recursive: true, force: true });
  const broken = usePaseoNpm({ failInstall: true });
  delete env.FOLIO_SKIP_PASEO_SETUP;
  env.FOLIO_INSTALL_PASEO = "1";
  const install = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(install.code).toBe(1);
  expect(install.stderr).toContain("paseo-install");
  expect(install.stdout + install.stderr).not.toContain("private-npm-diagnostic-fixture");
  expect(readNpmLog(broken.log)).not.toContain("leaked");
  expect((await run(path.join(bin, "folio"), ["--help"])).code).toBe(0);
}, 120_000);

posixTest("FOLIO_INSTALL_PASEO=1 installs without a terminal and Ctrl+C does not", async () => {
  const consented = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  env.FOLIO_INSTALL_PASEO = "1";
  const installed = await runInstaller({ mode: "setsid", stdin: "n\n" });
  expect(installed.code, installed.stderr).toBe(0);
  expect(installed.stdout).toContain("Installed the official Paseo CLI");
  expect(installed.stdout).not.toContain("[y/N]");
  expect(readNpmLog(consented.log)).toMatch(/^install /m);

  const cancelled = usePaseoNpm();
  delete env.FOLIO_SKIP_PASEO_SETUP;
  delete env.FOLIO_INSTALL_PASEO;
  const interrupted = await runInstaller({ mode: "int" });
  expect(interrupted.code).toBe(130);
  expect(readNpmLog(cancelled.log)).not.toMatch(/^install /m);
  expect(existsSync(path.join(bin, "folio"))).toBe(true);
}, 120_000);

function usePaseoNpm(options: { failInstall?: boolean } = {}) {
  const tools = path.join(root, `paseo-tools-${Date.now()}`);
  const log = path.join(root, `npm-log-${Date.now()}`);
  const fakePrefix = path.join(root, `npm-prefix-${Date.now()}`);
  mkdirSync(tools);
  const nodeModules = path.join(source, "node_modules");
  const fail = options.failInstall ? "printf 'private-npm-diagnostic-fixture\\n'; exit 1" : "";
  writeFileSync(path.join(tools, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(log)}
if [ "$1" = ci ]; then ln -sfn ${shellQuote(nodeModules)} node_modules; exit 0; fi
if [ "$1" = run ]; then mkdir -p dist/client && printf fixture > dist/client/index.html; exit 0; fi
if [ "$1" = prefix ]; then printf '%s\\n' ${shellQuote(fakePrefix)}; exit 0; fi
if [ "$1" = install ]; then
  umask >> ${shellQuote(log)}
  if [ -n "\${FOLIO_TOKEN-}\${DESK_TOKEN-}\${PASEO_PASSWORD-}\${FOLIO_PASEO_PASSWORD-}\${PASEO_LOCAL_CREDENTIAL-}" ]; then printf 'leaked\\n' >> ${shellQuote(log)}; fi
  ${fail}
  mkdir -p ${shellQuote(path.join(fakePrefix, "bin"))} ${shellQuote(path.join(fakePrefix, "lib/node_modules/@getpaseo/cli"))}
  printf '#!/bin/sh\\n' > ${shellQuote(path.join(fakePrefix, "bin", "paseo"))}
  chmod 755 ${shellQuote(path.join(fakePrefix, "bin", "paseo"))}
  printf '{}\\n' > ${shellQuote(path.join(fakePrefix, "lib/node_modules/@getpaseo/cli/package.json"))}
  exit 0
fi
printf 'unexpected npm %s\\n' "$*" >&2
exit 1
`, { mode: 0o755 });
  const filtered = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir && !existsSync(path.join(dir, "paseo")));
  env.PATH = [tools, path.dirname(process.execPath), ...filtered].join(path.delimiter);
  env.NODE_PATH = nodeModules;
  env.FOLIO_TOKEN = "leak-token";
  env.PASEO_PASSWORD = "leak-pw";
  return { log, prefix: fakePrefix, prefixBin: path.join(fakePrefix, "bin") };
}

function readNpmLog(log: string) {
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function runInstaller(options: { mode: "setsid" | "pty" | "int"; stdin?: string; answer?: string; umask?: string }) {
  const script = path.join(source, "scripts/install.sh");
  const prefix = options.umask ? `umask ${options.umask}; ` : "";
  if (options.mode === "setsid") {
    const result = spawnSync("/usr/bin/python3", ["-c", INSTALL_SETSID, `${prefix}exec bash ${shellQuote(script)}`], {
      cwd, env, encoding: "utf8", input: options.stdin, timeout: 90_000,
    });
    return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  const result = spawnSync("/usr/bin/python3", ["-c", INSTALL_PTY, options.mode, options.answer ?? "", "bash", "-c", `${prefix}exec bash ${shellQuote(script)}`], {
    cwd, env, encoding: "utf8", input: options.stdin, timeout: 90_000,
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const INSTALL_SETSID = `
import os, sys
os.setsid()
os.execvpe("bash", ["bash", "-c", sys.argv[1]], os.environ)
`;

const INSTALL_PTY = `
import os, pty, select, signal, sys
mode, answer = sys.argv[1], sys.argv[2].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[3], sys.argv[3:], os.environ)
output = bytearray()
sent = False
while True:
    ready, _, _ = select.select([fd], [], [], 90)
    if not ready:
        try: os.killpg(pid, signal.SIGKILL)
        except OSError: pass
        sys.stderr.write("timed out waiting for the Paseo prompt\\n")
        sys.exit(124)
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    output += chunk
    if sent or b"[y/N]" not in output: continue
    sent = True
    if mode == "int": os.killpg(pid, signal.SIGINT)
    else: os.write(fd, answer)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(output)
if os.WIFEXITED(status): sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status): sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`;
