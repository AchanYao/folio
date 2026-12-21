import { WORKSPACE_LABEL_COLORS, normalizeWorkspaceLabelName as protocolNormalize, workspaceLabelKey as protocolKey } from "@getpaseo/protocol/workspace-labels";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  PASEO_WORKSPACE_LABEL_COLORS,
  normalizeWorkspaceLabelName,
  workspaceLabelKey,
} from "@shared/paseo-workspace-labels.js";
import { openFolio } from "../server/open.js";
import { PASEO_WORKSPACE_LABELS_SETTING_KEY, readPaseoWorkspaceLabelSettings } from "../server/paseo-workspace-label-settings.js";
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

describe("Paseo workspace label settings", () => {
  it("matches @getpaseo/protocol workspace-labels colors and normalization exactly", () => {
    expect([...PASEO_WORKSPACE_LABEL_COLORS]).toEqual([...WORKSPACE_LABEL_COLORS]);
    for (const sample of ["  Folio  ", "  My   Label  ", "  UPPER  Case "]) {
      expect(normalizeWorkspaceLabelName(sample)).toBe(protocolNormalize(sample));
      expect(workspaceLabelKey(sample)).toBe(protocolKey(sample));
    }
  });

  it("defaults safely, reads legacy trial JSON compatibly, validates 5-field inputs, and enforces optimistic locking across restarts", async () => {
    const desk = await boot();
    opened.push({ root: desk.root, close: () => desk.close() });
    const auth = await login(desk.app, desk.passphrase);
    const request = (method: "GET" | "PATCH", body?: unknown) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));

    // Unset -> defaults
    const fresh = await request("GET");
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);

    // Corrupted JSON or invalid stored payload -> defaults
    for (const corrupted of [
      "{bad json",
      JSON.stringify({ enabled: "yes" }),
      JSON.stringify({ enabled: true, sourceLabelEnabled: "bad", sourceLabelName: "Folio", sourceLabelColor: "indigo" }),
      JSON.stringify({ ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS, sourceLabelColor: "magenta" }),
      JSON.stringify({ ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS, sourceLabelName: "   " }),
    ]) {
      desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, corrupted);
      expect(readPaseoWorkspaceLabelSettings(desk.store)).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);
      expect(await (await request("GET")).json()).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);
    }

    // Legacy trial JSON read compatibility: folds enabled && sourceLabelEnabled !== false and strips attentionLabel* keys
    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify({
      enabled: true,
      sourceLabelEnabled: false,
      sourceLabelName: "  Legacy   Folio ",
      sourceLabelColor: "teal",
      attentionLabelEnabled: true,
      attentionLabelName: "Needs You",
      attentionLabelColor: "pink",
      version: 4,
      updatedAt: "2026-12-21T07:00:00.000Z",
    }));
    expect(await (await request("GET")).json()).toEqual({
      enabled: false,
      sourceLabelName: "Legacy Folio",
      sourceLabelColor: "teal",
      version: 4,
      updatedAt: "2026-12-21T07:00:00.000Z",
    });

    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify({
      enabled: true,
      sourceLabelEnabled: true,
      sourceLabelName: "Folio",
      sourceLabelColor: "indigo",
      attentionLabelEnabled: true,
      attentionLabelName: "Folio",
      attentionLabelColor: "pink",
      version: 0,
      updatedAt: null,
    }));
    expect(await (await request("GET")).json()).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);

    const basePayload = {
      enabled: true,
      sourceLabelName: "Folio",
      sourceLabelColor: "indigo",
      version: 0,
    };

    // Invalid field payloads -> 400 bad_field
    const invalidBodies: Array<Record<string, unknown>> = [
      { ...basePayload, enabled: "true" },
      { ...basePayload, sourceLabelName: 123 },
      { ...basePayload, sourceLabelName: "   " },
      { ...basePayload, sourceLabelName: "a".repeat(41) },
      { ...basePayload, sourceLabelName: "Folio\nNext" },
      { ...basePayload, sourceLabelName: "Folio\u0007Bell" },
      { ...basePayload, sourceLabelName: "Folio\u007fDel" },
      { ...basePayload, sourceLabelColor: "purple" },
      { ...basePayload, sourceLabelColor: "#ff00aa" },
      { ...basePayload, version: -1 },
      { ...basePayload, version: 1.5 },
    ];
    for (const body of invalidBodies) {
      const rejected = await request("PATCH", body);
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
    }

    // Valid save writes clean 5-field JSON object -> version 1
    const saved1Res = await request("PATCH", {
      enabled: false,
      sourceLabelName: "  Custom   Tag  ",
      sourceLabelColor: "sky",
      version: 0,
    });
    expect(saved1Res.status).toBe(200);
    const saved1 = await saved1Res.json();
    expect(Object.keys(saved1).sort()).toEqual(["enabled", "sourceLabelColor", "sourceLabelName", "updatedAt", "version"]);
    expect(saved1).toMatchObject({
      enabled: false,
      sourceLabelName: "Custom Tag",
      sourceLabelColor: "sky",
      version: 1,
    });
    expect(typeof saved1.updatedAt).toBe("string");
    const storedRaw = JSON.parse(desk.store.settings.getSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY)!) as Record<string, unknown>;
    expect(Object.keys(storedRaw).sort()).toEqual(["enabled", "sourceLabelColor", "sourceLabelName", "updatedAt", "version"]);

    // Stale version -> 409 conflict
    const stale = await request("PATCH", {
      ...basePayload,
      sourceLabelName: "Antou",
      version: 0,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "conflict" } });

    // Valid 40-char name + custom color -> version 2
    const maxName = `  ${"a".repeat(40)}  `;
    const saved2Res = await request("PATCH", {
      enabled: true,
      sourceLabelName: maxName,
      sourceLabelColor: "teal",
      version: 1,
    });
    expect(saved2Res.status).toBe(200);
    expect(await saved2Res.json()).toMatchObject({
      enabled: true,
      sourceLabelName: "a".repeat(40),
      sourceLabelColor: "teal",
      version: 2,
    });

    // Persists across Folio restart
    await desk.close();
    const reopened = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: desk.dataDir },
      { opener: () => new FakeSession(), waitTimeoutMs: 30 },
    );
    opened[opened.length - 1] = { root: desk.root, close: () => reopened.close() };
    const reopenedAuth = await login(reopened.app, desk.passphrase);
    const persisted = await reopened.app.request(
      "http://localhost/api/settings/paseo-workspace-labels",
      authed(reopenedAuth),
    );
    expect(persisted.status).toBe(200);
    expect(await persisted.json()).toMatchObject({
      enabled: true,
      sourceLabelName: "a".repeat(40),
      sourceLabelColor: "teal",
      version: 2,
    });
  });

  it("requires human session + CSRF/Origin and rejects bearer tokens", async () => {
    const desk = await boot();
    opened.push({ root: desk.root, close: () => desk.close() });
    const auth = await login(desk.app, desk.passphrase);

    expect((await desk.app.request("http://localhost/api/settings/paseo-workspace-labels")).status).toBe(401);

    const payload = JSON.stringify({ ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS, enabled: false });
    const noCsrf = await desk.app.request("http://localhost/api/settings/paseo-workspace-labels", {
      method: "PATCH",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: payload,
    });
    expect(noCsrf.status).toBe(403);

    const crossOrigin = await desk.app.request("http://localhost/api/settings/paseo-workspace-labels", {
      method: "PATCH",
      headers: { cookie: auth.cookie, origin: "http://evil.example", "x-desk-csrf": auth.csrf, "content-type": "application/json" },
      body: payload,
    });
    expect(crossOrigin.status).toBe(403);

    const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "admin" }),
    }));
    expect(tokenRes.status).toBe(201);
    const { token: adminToken } = (await tokenRes.json()) as { token: string };
    const bearerGet = await desk.app.request("http://localhost/api/settings/paseo-workspace-labels", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(bearerGet.status).toBe(401);
    const bearerPatch = await desk.app.request("http://localhost/api/settings/paseo-workspace-labels", {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: payload,
    });
    expect(bearerPatch.status).toBe(401);
  });
});
