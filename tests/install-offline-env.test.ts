import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { offlineInstallEnv, type OfflineInstallEnvOptions } from "./install-offline-env.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-offline-env-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeHeaders(prefix: string, version = "24.20.0", options: { commonGypiAtRoot?: boolean } = {}) {
  const include = path.join(prefix, "include", "node");
  mkdirSync(include, { recursive: true });
  writeFileSync(path.join(include, "node.h"), "");
  if (options.commonGypiAtRoot) writeFileSync(path.join(prefix, "common.gypi"), "");
  else writeFileSync(path.join(include, "common.gypi"), "");
  const [major, minor, patch] = version.split(".");
  writeFileSync(path.join(include, "node_version.h"),
    `#define NODE_MAJOR_VERSION ${major}\n#define NODE_MINOR_VERSION ${minor}\n#define NODE_PATCH_VERSION ${patch}\n`);
}

function writeNodeGypCache(cacheRoot: string, version = "24.20.0", options: { installVersion?: boolean } = {}) {
  const versionDir = path.join(cacheRoot, version);
  mkdirSync(path.join(versionDir, "include", "node"), { recursive: true });
  writeFileSync(path.join(versionDir, "include", "node", "node.h"), "");
  if (options.installVersion !== false) writeFileSync(path.join(versionDir, "installVersion"), "11");
}

function prefixAt(name: string, version = "24.20.0"): { prefix: string; execPath: string } {
  const prefix = path.join(root, name);
  writeHeaders(prefix, version);
  const execPath = path.join(prefix, "bin", "node");
  mkdirSync(path.dirname(execPath), { recursive: true });
  writeFileSync(execPath, "");
  return { prefix, execPath };
}

function envFor(execPath: string, options: Partial<OfflineInstallEnvOptions> = {}) {
  return offlineInstallEnv({ HOME: path.join(root, "empty-home") }, {
    platform: "linux",
    execPath,
    nodeVersion: "24.20.0",
    nodePrefix: "",
    home: path.join(root, "empty-home"),
    ...options,
  });
}

test("uses matching local Node headers and writes only the modern config key on Node 24", () => {
  const { prefix, execPath } = prefixAt("node-24");
  const env = envFor(execPath);
  expect(env.npm_package_config_node_gyp_nodedir).toBe(prefix);
  expect(env).not.toHaveProperty("npm_config_nodedir");
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_devdir");
});

test("writes legacy npm_config keys as well on Node 22", () => {
  const { prefix, execPath } = prefixAt("node-22", "22.13.1");
  const env = envFor(execPath, { nodeVersion: "22.13.1" });
  expect(env.npm_package_config_node_gyp_nodedir).toBe(prefix);
  expect(env.npm_config_nodedir).toBe(prefix);
});

test("resolves headers through a symlinked node executable", () => {
  const { prefix } = prefixAt("real-node");
  const link = path.join(root, "symlink-bin");
  mkdirSync(link);
  const linkedBinary = path.join(link, "node");
  symlinkSync(path.join(prefix, "bin", "node"), linkedBinary);
  const env = envFor(linkedBinary);
  expect(env.npm_package_config_node_gyp_nodedir).toBe(prefix);
});

test("accepts common.gypi at the prefix root and a node_prefix fallback", () => {
  const prefix = path.join(root, "root-gypi");
  writeHeaders(prefix, "24.20.0", { commonGypiAtRoot: true });
  const env = envFor(path.join(root, "unrelated", "bin", "node"), { nodePrefix: prefix });
  expect(env.npm_package_config_node_gyp_nodedir).toBe(prefix);
});

test("rejects mismatched header versions and falls back to the node-gyp devdir cache", () => {
  const { execPath } = prefixAt("wrong-version", "24.19.0");
  const home = path.join(root, "home");
  const cache = path.join(home, "Library", "Caches", "node-gyp");
  writeNodeGypCache(cache, "24.20.0");
  const env = envFor(execPath, { platform: "darwin", home });
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_nodedir");
  expect(env.npm_package_config_node_gyp_devdir).toBe(cache);
  expect(env).not.toHaveProperty("npm_config_devdir");
});

test("skips a devdir cache without installVersion", () => {
  const home = path.join(root, "home-incomplete");
  writeNodeGypCache(path.join(home, ".cache", "node-gyp"), "24.20.0", { installVersion: false });
  const env = envFor(path.join(root, "missing-bin", "node"), { home });
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_devdir");
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_nodedir");
});

test("prefers XDG_CACHE_HOME then HOME/.cache for Linux devdir and includes legacy keys on Node 22", () => {
  const home = path.join(root, "linux-home");
  const xdg = path.join(root, "xdg-cache");
  writeNodeGypCache(path.join(home, ".cache", "node-gyp"), "22.13.1");
  const fallback = envFor(path.join(root, "absent", "node"), { home, nodeVersion: "22.13.1" });
  expect(fallback.npm_package_config_node_gyp_devdir).toBe(path.join(home, ".cache", "node-gyp"));
  expect(fallback.npm_config_devdir).toBe(path.join(home, ".cache", "node-gyp"));

  const perXdgCache = path.join(xdg, "node-gyp");
  writeNodeGypCache(perXdgCache, "22.13.1");
  const preferred = envFor(path.join(root, "absent", "node"), {
    home, xdgCacheHome: xdg, nodeVersion: "22.13.1",
  });
  expect(preferred.npm_package_config_node_gyp_devdir).toBe(perXdgCache);
});

test("returns no header or cache overrides when neither local headers nor cache exist", () => {
  const env = envFor(path.join(root, "absent", "node"));
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_nodedir");
  expect(env).not.toHaveProperty("npm_config_nodedir");
  expect(env).not.toHaveProperty("npm_package_config_node_gyp_devdir");
  expect(env).not.toHaveProperty("npm_config_devdir");
  expect(env).not.toHaveProperty("npm_config_cache");
  expect(env).toMatchObject({ npm_config_prefer_offline: "true", npm_config_audit: "false", npm_config_fund: "false" });
});

test("respects caller-supplied header config case-insensitively", () => {
  const { execPath } = prefixAt("node-24");
  for (const [key, value] of [
    ["NPM_CONFIG_NODEDIR", "/custom/headers"],
    ["npm_package_config_node_gyp_nodedir", "/custom/headers"],
    ["NPM_CONFIG_DEVDIR", "/custom/devdir"],
    ["npm_package_config_node_gyp_devdir", "/custom/devdir"],
  ]) {
    const explicit = { [key]: value, HOME: root };
    const env = offlineInstallEnv(explicit, {
      platform: "linux", execPath, nodeVersion: "24.20.0", nodePrefix: "", home: root,
    });
    expect(env).not.toHaveProperty("npm_package_config_node_gyp_nodedir");
    expect(env).not.toHaveProperty("npm_config_nodedir");
    expect(env).not.toHaveProperty("npm_package_config_node_gyp_devdir");
    expect(env).not.toHaveProperty("npm_config_devdir");
    expect(env).not.toHaveProperty(key.toLowerCase());
    expect({ ...explicit, ...env }[key]).toBe(value);
  }
});

test("treats empty explicit values as unset", () => {
  const { prefix, execPath } = prefixAt("node-24");
  const env = offlineInstallEnv({ NPM_CONFIG_NODEDIR: "", HOME: root }, {
    platform: "linux", execPath, nodeVersion: "24.20.0", nodePrefix: "", home: root,
  });
  expect(env.npm_package_config_node_gyp_nodedir).toBe(prefix);
});

test("reuses a host npm cache (including symlinks) unless npm_config_cache is set", () => {
  const home = path.join(root, "cache-home");
  const realCache = path.join(root, "real-npm-cache");
  mkdirSync(realCache);
  mkdirSync(home);
  symlinkSync(realCache, path.join(home, ".npm"));
  const env = envFor(path.join(root, "absent", "node"), { home });
  expect(env.npm_config_cache).toBe(path.join(home, ".npm"));

  const explicit = offlineInstallEnv({ HOME: home, NPM_CONFIG_CACHE: "/custom/cache" }, {
    platform: "linux", execPath: path.join(root, "absent", "node"), nodeVersion: "24.20.0",
    nodePrefix: "", home,
  });
  expect(explicit).not.toHaveProperty("npm_config_cache");
});

test("does not override caller-supplied npm behavior settings", () => {
  const env = offlineInstallEnv({
    HOME: root,
    NPM_CONFIG_PREFER_OFFLINE: "false",
    npm_config_audit: "true",
    NPM_CONFIG_FUND: "true",
  }, {
    platform: "linux", execPath: path.join(root, "absent", "node"), nodeVersion: "24.20.0",
    nodePrefix: "", home: root,
  });
  expect(env).not.toHaveProperty("npm_config_prefer_offline");
  expect(env).not.toHaveProperty("npm_config_audit");
  expect(env).not.toHaveProperty("npm_config_fund");
});