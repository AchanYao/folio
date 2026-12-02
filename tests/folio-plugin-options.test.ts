import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFolioOptions, type FolioOptions } from "../server/plugin/options.js";
import type { FolioSettingsValues } from "../shared/plugin.js";

const created: string[] = [];
const base: FolioSettingsValues = { dataDir: "", port: 47321, browserUrl: "" };

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "folio-plugin-options-"));
  created.push(directory);
  return realpathSync.native(directory);
}

function options(settings: FolioSettingsValues, env: NodeJS.ProcessEnv = {}): FolioOptions {
  const result = resolveFolioOptions(settings, { FOLIO_HOME: tempDir(), ...env });
  if (!result.ok) throw new Error(result.message);
  return result.options;
}

afterEach(() => {
  while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true });
});

describe("resolveFolioOptions", () => {
  it("defaults to ~/.folio/data and a loopback browser URL", () => {
    const home = tempDir();
    const resolved = options(base, { FOLIO_HOME: home });
    expect(resolved.dataDir).toBe(path.join(home, "data"));
    expect(resolved.port).toBe(47321);
    expect(resolved.browserUrl).toBe("http://127.0.0.1:47321");
    expect(resolved.credentialFile).toBe(path.join(resolved.dataDir, "owner-passphrase.txt"));
  });

  it("requires an existing absolute custom data directory", () => {
    const relative = resolveFolioOptions({ ...base, dataDir: "data/desk" }, {});
    expect(relative).toMatchObject({ ok: false });
    const missing = resolveFolioOptions({ ...base, dataDir: path.join(tempDir(), "missing") }, {});
    expect(missing).toMatchObject({ ok: false });
    const existing = tempDir();
    expect(options({ ...base, dataDir: existing }).dataDir).toBe(existing);
  });

  it("rejects a demo data directory", () => {
    const demo = path.join(tempDir(), "demo");
    mkdirSync(demo);
    expect(resolveFolioOptions({ ...base, dataDir: demo }, {})).toMatchObject({ ok: false });
  });

  it("parses port overrides and rejects invalid ports", () => {
    expect(options(base, { FOLIO_PLUGIN_PORT: "5055" }).port).toBe(5055);
    expect(resolveFolioOptions(base, { FOLIO_PLUGIN_PORT: "0" })).toMatchObject({ ok: false });
    expect(resolveFolioOptions(base, { FOLIO_PLUGIN_PORT: "abc" })).toMatchObject({ ok: false });
  });

  it("validates browser URL overrides", () => {
    expect(options(base, { FOLIO_PLUGIN_BROWSER_URL: "https://folio.example.com/" }).browserUrl).toBe(
      "https://folio.example.com",
    );
    expect(resolveFolioOptions(base, { FOLIO_PLUGIN_BROWSER_URL: "ftp://folio.example.com" })).toMatchObject({
      ok: false,
    });
    expect(
      resolveFolioOptions(base, { FOLIO_PLUGIN_BROWSER_URL: "https://user:secret@folio.example.com" }),
    ).toMatchObject({ ok: false });
  });
});