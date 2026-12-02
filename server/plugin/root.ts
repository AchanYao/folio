import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { FOLIO_PLUGIN_ID } from "../../shared/plugin.js";

export type FolioRootResult =
  | { ok: true; root: string }
  | { ok: false; message: string };

export const INSTALL_MARKER_FILE = ".paseo-plugin-install.json";
const MARKER_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function paseoHome(env: NodeJS.ProcessEnv): string {
  const configured = env.PASEO_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homedir(), ".paseo");
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** A plugin source is the Folio checkout only when it contains this manifest and runtime. */
function canonicalFolioRoot(directory: string): string | undefined {
  let root: string;
  try {
    if (!statSync(directory).isDirectory()) return undefined;
    root = realpathSync.native(directory);
  } catch {
    return undefined;
  }
  if (!existsSync(path.join(root, "server", "main.ts"))) return undefined;
  if (!existsSync(path.join(root, "paseo-plugin.json"))) return undefined;
  const manifest = readJson(path.join(root, "paseo-plugin.json")) as { id?: unknown } | undefined;
  if (manifest?.id !== FOLIO_PLUGIN_ID) return undefined;
  const pkg = readJson(path.join(root, "package.json")) as { name?: unknown } | undefined;
  if (pkg?.name !== "folio") return undefined;
  return root;
}

/** The prepare step writes one marker into the checkout and the same value into the plugin bundle. */
function matchesInstallMarker(root: string, expected: string): boolean {
  const marker = readJson(path.join(root, INSTALL_MARKER_FILE)) as { plugin?: unknown; marker?: unknown } | undefined;
  return marker?.plugin === FOLIO_PLUGIN_ID && marker.marker === expected;
}

/** Paseo records each configured plugin's staged directory in `<PASEO_HOME>/config.json`. */
function configuredPaths(home: string): string[] {
  const config = readJson(path.join(home, "config.json")) as {
    plugins?: Record<string, { path?: unknown }>;
  } | undefined;
  const plugins = config?.plugins;
  if (!plugins || typeof plugins !== "object") return [];
  const paths: string[] = [];
  for (const entry of Object.values(plugins)) {
    if (entry && typeof entry.path === "string" && path.isAbsolute(entry.path)) paths.push(entry.path);
  }
  return paths;
}

/** Managed Git and npm installations stage a checkout under `plugins/<id>/<uuid>/checkout`. */
function managedCheckouts(home: string): string[] {
  const pluginRoot = path.join(home, "plugins");
  let ids: string[];
  try {
    ids = readdirSync(pluginRoot);
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const id of ids) {
    let versions: string[];
    try {
      versions = readdirSync(path.join(pluginRoot, id));
    } catch {
      continue;
    }
    for (const version of versions) paths.push(path.join(pluginRoot, id, version, "checkout"));
  }
  return paths;
}

export function resolveFolioRoot(env: NodeJS.ProcessEnv, expectedMarker: string): FolioRootResult {
  if (!MARKER_PATTERN.test(expectedMarker)) {
    return {
      ok: false,
      message: "当前插件缺少安装标记。请运行 `npm run build:paseo` 后重载插件。",
    };
  }

  const override = env.FOLIO_PLUGIN_ROOT?.trim();
  if (override) {
    if (!path.isAbsolute(override)) {
      return { ok: false, message: "FOLIO_PLUGIN_ROOT 必须是绝对路径。" };
    }
    const root = canonicalFolioRoot(override);
    if (!root || !matchesInstallMarker(root, expectedMarker)) {
      return {
        ok: false,
        message: `FOLIO_PLUGIN_ROOT 与当前插件版本不匹配（安装标记不同）：${override}`,
      };
    }
    return { ok: true, root };
  }

  const home = paseoHome(env);
  const candidates = [...configuredPaths(home), ...managedCheckouts(home)];
  // Select only the checkout prepared with this exact plugin bundle. A managed update starts the
  // candidate before rewriting config.json, so the configured path may still name the old revision.
  const roots = [
    ...new Set(
      candidates
        .map((candidate) => canonicalFolioRoot(candidate))
        .filter((root): root is string => root !== undefined && matchesInstallMarker(root, expectedMarker)),
    ),
  ];

  if (roots.length === 1) return { ok: true, root: roots[0]! };
  if (roots.length > 1) {
    return {
      ok: false,
      message: `找到多个与当前插件版本匹配的 Folio 安装目录，无法确定应托管哪一个：\n${roots.join("\n")}\n请设置 FOLIO_PLUGIN_ROOT 后重载插件。`,
    };
  }
  return {
    ok: false,
    message:
      "找不到与当前插件版本匹配的 Folio 安装目录（安装标记不匹配）。" +
      "请从 Folio 目录重新安装插件，或在 Folio 目录运行 `npm run build:paseo` 后重载插件。",
  };
}