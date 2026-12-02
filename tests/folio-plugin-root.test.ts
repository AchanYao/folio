import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INSTALL_MARKER_FILE, resolveFolioRoot } from "../server/plugin/root.js";

const created: string[] = [];
const markerA = "11111111-1111-4111-8111-111111111111";
const markerB = "22222222-2222-4222-8222-222222222222";

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "folio-plugin-"));
  created.push(directory);
  return realpathSync.native(directory);
}

function folioCheckout(root: string, marker = markerA): void {
  mkdirSync(path.join(root, "server"), { recursive: true });
  writeFileSync(path.join(root, "server", "main.ts"), "");
  writeFileSync(path.join(root, "paseo-plugin.json"), JSON.stringify({ id: "folio" }));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "folio" }));
  writeFileSync(path.join(root, INSTALL_MARKER_FILE), JSON.stringify({ plugin: "folio", marker }));
}

function paseoHome(plugins: Record<string, { path: string }>): string {
  const home = tempDir();
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, plugins }));
  return home;
}

afterEach(() => {
  while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true });
});

describe("resolveFolioRoot", () => {
  it("uses the configured plugin path for a directory installation", () => {
    const root = tempDir();
    folioCheckout(root);
    const home = paseoHome({ folio: { path: root } });
    expect(resolveFolioRoot({ PASEO_HOME: home }, markerA)).toEqual({ ok: true, root });
  });

  it("finds a managed checkout when config only names another plugin", () => {
    const home = paseoHome({});
    const checkout = path.join(home, "plugins", "folio", "version-id", "checkout");
    mkdirSync(checkout, { recursive: true });
    folioCheckout(checkout, markerB);
    expect(resolveFolioRoot({ PASEO_HOME: home }, markerB)).toEqual({ ok: true, root: realpathSync.native(checkout) });
  });

  it("selects the prepared candidate while config still names the old checkout", () => {
    const oldRoot = tempDir();
    folioCheckout(oldRoot, markerA);
    const home = paseoHome({ folio: { path: oldRoot } });
    const candidate = path.join(home, "plugins", "folio", "candidate-id", "checkout");
    mkdirSync(candidate, { recursive: true });
    folioCheckout(candidate, markerB);
    expect(resolveFolioRoot({ PASEO_HOME: home }, markerB)).toEqual({
      ok: true,
      root: realpathSync.native(candidate),
    });
    expect(resolveFolioRoot({ PASEO_HOME: home }, markerA)).toEqual({ ok: true, root: oldRoot });
  });

  it("refuses a configured path that is not a Folio checkout", () => {
    const notFolio = tempDir();
    writeFileSync(path.join(notFolio, "package.json"), JSON.stringify({ name: "other" }));
    const home = paseoHome({ other: { path: notFolio } });
    expect(resolveFolioRoot({ PASEO_HOME: home }, markerA)).toMatchObject({ ok: false });
  });

  it("reports ambiguity instead of choosing between two identical markers", () => {
    const first = tempDir();
    const second = tempDir();
    folioCheckout(first, markerA);
    folioCheckout(second, markerA);
    const home = paseoHome({ first: { path: first }, second: { path: second } });
    const result = resolveFolioRoot({ PASEO_HOME: home }, markerA);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(first);
  });

  it("fails closed when no checkout carries the bundled marker", () => {
    const root = tempDir();
    folioCheckout(root, markerA);
    expect(resolveFolioRoot({ PASEO_HOME: paseoHome({ folio: { path: root } }) }, markerB)).toMatchObject({
      ok: false,
    });
    expect(resolveFolioRoot({ PASEO_HOME: tempDir() }, "")).toMatchObject({ ok: false });
  });

  it("honours a matching FOLIO_PLUGIN_ROOT and rejects a mismatched one", () => {
    const root = tempDir();
    folioCheckout(root, markerB);
    expect(resolveFolioRoot({ PASEO_HOME: tempDir(), FOLIO_PLUGIN_ROOT: root }, markerB)).toEqual({ ok: true, root });
    expect(resolveFolioRoot({ PASEO_HOME: tempDir(), FOLIO_PLUGIN_ROOT: root }, markerA)).toMatchObject({
      ok: false,
    });
    expect(resolveFolioRoot({ PASEO_HOME: tempDir(), FOLIO_PLUGIN_ROOT: "relative/path" }, markerB)).toMatchObject({
      ok: false,
    });
  });
});