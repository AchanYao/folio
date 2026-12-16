import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface OfflineInstallEnvOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  nodeVersion?: string;
  nodePrefix?: string;
  home?: string;
  xdgCacheHome?: string;
}

const HEADER_CONFIG_KEYS = [
  "npm_package_config_node_gyp_nodedir",
  "npm_config_nodedir",
  "npm_package_config_node_gyp_devdir",
  "npm_config_devdir",
];

export function offlineInstallEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: OfflineInstallEnvOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const nodeVersion = normalizeVersion(options.nodeVersion ?? process.versions.node);
  const major = Number(nodeVersion.split(".")[0]);
  const execPath = options.execPath ?? process.execPath;
  const nodePrefix = options.nodePrefix ?? process.config?.variables?.node_prefix;
  const home = options.home ?? (env.HOME || homedir());
  const xdgCacheHome = options.xdgCacheHome ?? (env.XDG_CACHE_HOME || undefined);
  const hasExplicit = (name: string) => envExplicit(env, name);
  const overrides: Record<string, string> = {};

  if (!HEADER_CONFIG_KEYS.some(hasExplicit)) {
    const nodedir = findNodeHeaders(execPath, nodeVersion, nodePrefix);
    if (nodedir) {
      overrides.npm_package_config_node_gyp_nodedir = nodedir;
      if (major < 24) overrides.npm_config_nodedir = nodedir;
    } else {
      const devdir = findNodeGypCache(platform, home, xdgCacheHome, nodeVersion);
      if (devdir) {
        overrides.npm_package_config_node_gyp_devdir = devdir;
        if (major < 24) overrides.npm_config_devdir = devdir;
      }
    }
  }

  if (!hasExplicit("npm_config_cache")) {
    const cache = path.join(home, ".npm");
    try {
      accessSync(cache, constants.R_OK | constants.W_OK);
      overrides.npm_config_cache = cache;
    } catch {
      // No host cache: let npm fall back to the isolated HOME cache.
    }
  }

  const npmDefaults: Record<string, string> = {
    npm_config_prefer_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
  for (const [key, value] of Object.entries(npmDefaults)) {
    if (!hasExplicit(key)) overrides[key] = value;
  }
  return overrides;
}

function normalizeVersion(version: string): string {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : version;
}

function envExplicit(env: NodeJS.ProcessEnv, name: string): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === name && typeof value === "string" && value.length > 0) return true;
  }
  return false;
}

function findNodeHeaders(execPath: string, nodeVersion: string, nodePrefix: unknown): string | null {
  const candidates = [path.resolve(path.dirname(execPath), "..")];
  try {
    const resolved = realpathSync(execPath);
    candidates.push(path.resolve(path.dirname(resolved), ".."));
  } catch {
    // Symlink targets may not exist in a synthetic environment.
  }
  if (typeof nodePrefix === "string" && nodePrefix.length > 0) candidates.push(path.resolve(nodePrefix));

  for (const candidate of new Set(candidates)) {
    if (headersMatch(candidate, nodeVersion)) return candidate;
  }
  return null;
}

function headersMatch(prefix: string, nodeVersion: string): boolean {
  const include = path.join(prefix, "include", "node");
  if (!existsSync(path.join(include, "node.h"))) return false;
  const commonGypi = path.join(include, "common.gypi");
  if (!existsSync(commonGypi) && !existsSync(path.join(prefix, "common.gypi"))) return false;
  const versionHeader = path.join(include, "node_version.h");
  if (!existsSync(versionHeader)) return false;
  try {
    const text = readFileSync(versionHeader, "utf8");
    const major = text.match(/#define\s+NODE_MAJOR_VERSION\s+(\d+)/)?.[1];
    const minor = text.match(/#define\s+NODE_MINOR_VERSION\s+(\d+)/)?.[1];
    const patch = text.match(/#define\s+NODE_PATCH_VERSION\s+(\d+)/)?.[1];
    return major !== undefined && minor !== undefined && patch !== undefined
      && `${Number(major)}.${Number(minor)}.${Number(patch)}` === nodeVersion;
  } catch {
    return false;
  }
}

function findNodeGypCache(
  platform: NodeJS.Platform,
  home: string,
  xdgCacheHome: string | undefined,
  nodeVersion: string,
): string | null {
  const roots: string[] = [];
  if (platform === "darwin") {
    roots.push(path.join(home, "Library", "Caches", "node-gyp"));
  } else if (platform === "linux") {
    if (xdgCacheHome) roots.push(path.join(xdgCacheHome, "node-gyp"));
    roots.push(path.join(home, ".cache", "node-gyp"));
  }
  for (const root of new Set(roots)) {
    const versionDir = path.join(root, nodeVersion);
    if (existsSync(path.join(versionDir, "include", "node", "node.h"))
      && existsSync(path.join(versionDir, "installVersion"))) {
      return root;
    }
  }
  return null;
}