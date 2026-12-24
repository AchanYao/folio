import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { isolateInstallEnv } from "./install-isolated-env.js";
import { offlineInstallEnv } from "./install-offline-env.js";

let root: string | undefined;

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

test("strips PASEO_HOME, XDG_DATA_HOME, FOLIO_INSTALL_PASEO, and FOLIO_CLI_ONLY case-insensitively", () => {
  const hostEnv: NodeJS.ProcessEnv = {
    PASEO_HOME: "/host/paseo",
    paseo_home: "/host/paseo-lower",
    XDG_DATA_HOME: "/host/xdg-data",
    Xdg_Data_Home: "/host/xdg-data-mixed",
    FOLIO_INSTALL_PASEO: "1",
    folio_install_paseo: "1",
    FOLIO_CLI_ONLY: "1",
    folio_cli_only: "1",
    XDG_CACHE_HOME: "/host/xdg-cache",
    UNRELATED_KEY: "keep",
  };
  const snapshot = { ...hostEnv };

  const isolated = isolateInstallEnv(hostEnv, { HOME: "/tmp/isolated-home" });

  expect(isolated).toEqual({
    XDG_CACHE_HOME: "/host/xdg-cache",
    UNRELATED_KEY: "keep",
    HOME: "/tmp/isolated-home",
  });
  expect(hostEnv).toEqual(snapshot);
});

test("strips extra keys and override case variants without leaking undefined entries", () => {
  const hostEnv: NodeJS.ProcessEnv = {
    FOLIO_REPO: "someone/fork",
    folio_repo: "other/fork",
    folio_skip_paseo_setup: "0",
    home: "/host/lower-home",
    FOLIO_REF: "stale-ref",
    PATH: "/usr/bin",
  };

  const isolated = isolateInstallEnv(
    hostEnv,
    { HOME: "/tmp/home", FOLIO_SKIP_PASEO_SETUP: "1", FOLIO_REF: undefined },
    ["FOLIO_REPO"],
  );

  expect(isolated).toEqual({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    FOLIO_SKIP_PASEO_SETUP: "1",
  });
  expect("FOLIO_REF" in isolated).toBe(false);
  expect("folio_skip_paseo_setup" in isolated).toBe(false);
  expect("home" in isolated).toBe(false);
});

test("allows explicit overrides for isolated keys when a test asks for them", () => {
  const isolated = isolateInstallEnv(
    { paseo_home: "/host/paseo", FOLIO_INSTALL_PASEO: "1" },
    { PASEO_HOME: "/tmp/custom-paseo" },
  );

  expect(isolated).toEqual({ PASEO_HOME: "/tmp/custom-paseo" });
});

test("preserves offline cache discovery from unstripped host env while isolating Paseo vars", () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-isolated-env-")));
  const hostHome = path.join(root, "host-home");
  const isolatedHome = path.join(root, "isolated-home");
  mkdirSync(path.join(hostHome, ".npm"), { recursive: true });
  mkdirSync(isolatedHome, { recursive: true });

  const hostEnv: NodeJS.ProcessEnv = {
    HOME: hostHome,
    PASEO_HOME: path.join(root, "host-paseo"),
    XDG_DATA_HOME: path.join(root, "host-xdg"),
    FOLIO_INSTALL_PASEO: "1",
    PATH: "/usr/bin",
  };

  const isolated = isolateInstallEnv(hostEnv, {
    ...offlineInstallEnv(hostEnv, { execPath: path.join(root, "absent", "node"), nodePrefix: "" }),
    HOME: isolatedHome,
  });

  expect(isolated.HOME).toBe(isolatedHome);
  expect(isolated.npm_config_cache).toBe(path.join(hostHome, ".npm"));
  expect(isolated.npm_config_prefer_offline).toBe("true");
  expect(isolated).not.toHaveProperty("PASEO_HOME");
  expect(isolated).not.toHaveProperty("XDG_DATA_HOME");
  expect(isolated).not.toHaveProperty("FOLIO_INSTALL_PASEO");
  expect(hostEnv.PASEO_HOME).toBe(path.join(root, "host-paseo"));
});
