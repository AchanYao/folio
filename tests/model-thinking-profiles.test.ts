import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { PaseoClient } from "@getpaseo/client";
import {
  highestThinkingOptionId,
  preferredModeIdFromCatalog,
  sortThinkingOptionsHighToLow,
  thinkingStrength,
} from "@shared/model-thinking.js";
import { buildCatalogProviders, readAgentProfileSummaries } from "../server/paseo/catalog-profiles.js";
import { resolveAutoModelCandidates } from "../server/domain/task-env.js";
import { FolioStore } from "../server/store/index.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("shared model thinking order", () => {
  it("sorts known strengths high to low and keeps unknown ids after them in original order", () => {
    const options = [
      { id: "unknown-b" }, { id: "low" }, { id: "extra_high" }, { id: "max" }, { id: "off" },
      { id: "unknown-a" }, { id: "persistent" }, { id: "auto" }, { id: "medium" }, { id: "ultra" },
    ];
    expect(sortThinkingOptionsHighToLow(options).map((item) => item.id)).toEqual([
      "persistent", "ultra", "max", "extra_high", "medium", "low", "auto", "off", "unknown-b", "unknown-a",
    ]);
    expect(thinkingStrength("off")).toBe(0);
    expect(thinkingStrength("none")).toBe(0);
    expect(thinkingStrength("xhigh")).toBe(6);
    expect(thinkingStrength("extra")).toBe(6);
    expect(thinkingStrength("unknown")).toBeNull();
  });

  it("picks the highest thinking option and the unattended mode", () => {
    expect(highestThinkingOptionId([{ id: "minimal" }, { id: "high" }, { id: "xhigh" }])).toBe("xhigh");
    expect(highestThinkingOptionId([])).toBeNull();
    expect(highestThinkingOptionId(null)).toBeNull();
    expect(preferredModeIdFromCatalog({
      modes: [{ id: "agent" }, { id: "safe", isUnattended: true }, { id: "yolo", isUnattended: false }],
    })).toBe("safe");
    expect(preferredModeIdFromCatalog({ modes: [{ id: "agent" }] })).toBeNull();
    expect(preferredModeIdFromCatalog(null)).toBeNull();
  });
});

describe("Paseo agentProfiles projection", () => {
  it("preserves an explicit profile modeId instead of replacing it with the unattended fallback", () => {
    const candidates = resolveAutoModelCandidates(
      [{ id: "p1", name: "Default", provider: "omp", model: "m", modeId: "write", thinkingOptionId: null }],
      {
        providers: [{
          id: "omp", enabled: true,
          modes: [{ id: "unattended", isUnattended: true }],
          models: [{ id: "m", thinkingOptions: [{ id: "high" }] }],
        }],
      },
    );
    expect(candidates).toEqual([{ provider: "omp/m", modeId: "write", thinkingOptionId: "high" }]);
  });

  it("keeps only the six whitelisted profile fields and catalog metadata, never secrets", async () => {
    const fake = {
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "omp", available: true }] }),
        listModels: async () => ({
          models: [{ id: "m", label: "M", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
        }),
        listModes: async () => ({ modes: [{ id: "agent", label: "Agent" }, { id: "safe", label: "Safe", isUnattended: true }] }),
      },
      config: {
        get: async () => ({
          config: {
            providers: { omp: { apiKey: "SECRET_PROVIDER_KEY" } },
            relay: { token: "SECRET_RELAY_TOKEN" },
            agentProfiles: [
              {
                id: "p1", name: "Default", provider: "omp", model: "m", modeId: "safe", thinkingOptionId: "high",
                systemPrompt: "SECRET_SYSTEM_PROMPT", notes: "SECRET_NOTES",
                options: { key: "SECRET_OPTIONS" }, featureValues: { f: "SECRET_FEATURES" }, color: "blue", icon: "x",
              },
              { id: "p2", name: "Off", provider: "omp", model: "m", enabled: false },
              { id: "p3", name: "No model", provider: "omp" },
              { id: "p4", name: "  ", provider: "omp", model: "m" },
            ],
          },
        }),
      },
    };
    const built = await buildCatalogProviders(fake as unknown as PaseoClient);
    expect(built.profiles).toEqual([
      { id: "p1", name: "Default", provider: "omp", model: "m", modeId: "safe", thinkingOptionId: "high" },
      { id: "p3", name: "No model", provider: "omp", model: null, modeId: null, thinkingOptionId: null },
    ]);
    expect(built.providers[0]).toMatchObject({
      modes: [{ id: "agent", label: "Agent" }, { id: "safe", label: "Safe", isUnattended: true }],
      models: [expect.objectContaining({ id: "m", isDefault: true })],
    });
    expect(JSON.stringify(built)).not.toMatch(/SECRET|systemPrompt|featureValues|notes|options/);
  });

  it("degrades cleanly when the daemon config API is missing or throws", async () => {
    const providers = {
      listAvailable: async () => ({ providers: [{ provider: "omp", available: true }] }),
      listModels: async () => ({ models: [{ id: "m", label: "M" }] }),
      listModes: async () => ({ modes: [{ id: "agent", label: "Agent" }] }),
    };
    expect(await readAgentProfileSummaries({ providers })).toBeUndefined();
    const builtWithout = await buildCatalogProviders({ providers } as unknown as PaseoClient);
    expect(builtWithout.profiles).toEqual([]);
    expect(builtWithout.providers).toHaveLength(1);

    const throwing = { providers, config: { get: async () => { throw new Error("old daemon"); } } };
    expect(await readAgentProfileSummaries(throwing)).toBeUndefined();
  });

  it("persists profiles separately, returns undefined for old rows, and resets them on endpoint change", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-profile-migrate-"));
    try {
      const file = path.join(root, "desk.sqlite");
      const raw = new Database(file);
      raw.exec(`
        CREATE TABLE connections (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'direct',
          relay_security TEXT, watch_enabled INTEGER NOT NULL DEFAULT 0, inject_folio_mcp INTEGER NOT NULL DEFAULT 1,
          server_id TEXT, endpoint_generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE connection_model_catalogs (
          connection_id TEXT PRIMARY KEY, endpoint_generation INTEGER NOT NULL, providers_json TEXT,
          fetched_at TEXT, source_seq INTEGER NOT NULL DEFAULT 0, issued_seq INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO connections(id, name, url, created_at, updated_at) VALUES ('con_old', '旧', 'ws://127.0.0.1:9/ws', 't0', 't0');
        INSERT INTO connection_model_catalogs(connection_id, endpoint_generation, providers_json, fetched_at)
          VALUES ('con_old', 0, '[]', 't1');
      `);
      raw.close();
      const store = new FolioStore(file);
      try {
        const columns = (store.db.prepare("PRAGMA table_info(connection_model_catalogs)").all() as Array<{ name: string }>).map((row) => row.name);
        expect(columns).toContain("profiles_json");
        expect(store.connections.getModelCatalog("con_old")).toEqual({ providers: [], fetchedAt: "t1" });
        const profiles = [{ id: "p1", name: "Default", provider: "omp", model: "m", modeId: null, thinkingOptionId: null }];
        expect(store.connections.reserveModelCatalogFetch("con_old", 0)).toBe(1);
        expect(store.connections.saveModelCatalog({ connectionId: "con_old", endpointGeneration: 0, seq: 1, providers: [], profiles, fetchedAt: "t2" })).toBe(true);
        expect(store.connections.getModelCatalog("con_old")).toEqual({ providers: [], profiles, fetchedAt: "t2" });
        const row = store.db.prepare("SELECT profiles_json FROM connection_model_catalogs WHERE connection_id = ?").get("con_old") as { profiles_json: string | null };
        expect(JSON.parse(row.profiles_json ?? "null")).toEqual(profiles);
        store.connections.updateConnection("con_old", { endpoint_generation: 1, updated_at: "t3" });
        expect(store.connections.reserveModelCatalogFetch("con_old", 1)).toBe(1);
        const reset = store.db.prepare("SELECT profiles_json FROM connection_model_catalogs WHERE connection_id = ?").get("con_old") as { profiles_json: string | null };
        expect(reset.profiles_json).toBeNull();
      } finally {
        store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts profile names through the catalog endpoint and stored snapshot", async () => {
    const session = new FakeSession();
    session.catalog = {
      providers: [{ id: "omp", label: "Omp", enabled: true, status: "ok", modes: [], models: [{ id: "m", label: "M" }] }],
      profiles: [{ id: "p1", name: "Default super-secret-token", provider: "omp", model: "m", modeId: null, thinkingOptionId: null }],
      workspaces: [],
      projects: [],
    };
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    }));
    const id = ((await created.json()) as { connection: { id: string } }).connection.id;
    desk.secrets.set(id, "super-secret-token");
    const catalog = await desk.app.request(`http://localhost/api/connections/${id}/catalog`, authed(auth));
    expect(catalog.status).toBe(200);
    const body = await catalog.json() as { profiles: Array<{ name: string; id: string }> };
    expect(body.profiles).toEqual([{ id: "p1", name: "Default [REDACTED]", provider: "omp", model: "m", modeId: null, thinkingOptionId: null }]);
    expect(JSON.stringify(body)).not.toContain("super-secret-token");
    const snapshotRow = desk.store.db.prepare("SELECT profiles_json FROM connection_model_catalogs WHERE connection_id = ?").get(id) as { profiles_json: string | null };
    expect(snapshotRow.profiles_json).not.toContain("super-secret-token");
    expect(desk.store.connections.getModelCatalog(id)?.profiles?.[0]?.name).toBe("Default [REDACTED]");
  });
});