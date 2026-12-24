import { WORKSPACE_LABEL_COLORS, normalizeWorkspaceLabelName as protocolNormalize, workspaceLabelKey as protocolKey } from "@getpaseo/protocol/workspace-labels";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ATTENTION_RULE,
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  DEFAULT_SOURCE_RULE,
  MAX_PASEO_WORKSPACE_LABEL_RULES,
  PASEO_WORKSPACE_LABEL_COLORS,
  normalizeWorkspaceLabelName,
  workspaceLabelKey,
  type PaseoWorkspaceLabelRule,
  type PaseoWorkspaceLabelSettings,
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

  it("defaults to builtin source + attention rules, upgrades legacy JSON seamlessly, validates dynamic rules & disabled task types, and enforces optimistic locking across restarts", async () => {
    const desk = await boot();
    opened.push({ root: desk.root, close: () => desk.close() });
    const auth = await login(desk.app, desk.passphrase);
    const request = (method: "GET" | "PATCH", body?: unknown) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));

    // Unset -> defaults (2 builtins: Folio / indigo, Needs you / pink)
    const fresh = await request("GET");
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);

    // Corrupted JSON or invalid stored payload -> defaults
    for (const corrupted of [
      "{bad json",
      JSON.stringify({ enabled: "yes" }),
      JSON.stringify({ enabled: true, sourceLabelEnabled: "bad", sourceLabelName: "Folio", sourceLabelColor: "indigo" }),
      JSON.stringify({ enabled: true, sourceLabelName: "Folio", sourceLabelColor: "magenta" }),
      JSON.stringify({ enabled: true, sourceLabelName: "   ", sourceLabelColor: "indigo" }),
      JSON.stringify({ enabled: true, rules: [DEFAULT_SOURCE_RULE], version: 0, updatedAt: null }),
    ]) {
      desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, corrupted);
      expect(readPaseoWorkspaceLabelSettings(desk.store)).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);
      expect(await (await request("GET")).json()).toEqual(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS);
    }

    // Legacy 5-field JSON read-side upgrade (preserves source name/color + adds default attention)
    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify({
      enabled: true,
      sourceLabelName: "  Legacy   Folio ",
      sourceLabelColor: "teal",
      version: 3,
      updatedAt: "2026-12-21T07:00:00.000Z",
    }));
    expect(await (await request("GET")).json()).toEqual({
      enabled: true,
      rules: [
        { id: "source", builtin: true, enabled: true, labelName: "Legacy Folio", labelColor: "teal", trigger: { kind: "source" } },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 3,
      updatedAt: "2026-12-21T07:00:00.000Z",
    });

    // Legacy 5-field JSON where sourceLabelName collides with "Needs you" -> attention auto-renamed to avoid conflict
    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify({
      enabled: true,
      sourceLabelName: "Needs You",
      sourceLabelColor: "sky",
      version: 1,
      updatedAt: null,
    }));
    const upgradedCollision = (await (await request("GET")).json()) as PaseoWorkspaceLabelSettings;
    expect(upgradedCollision.rules[0]).toMatchObject({ id: "source", labelName: "Needs You", labelColor: "sky" });
    expect(upgradedCollision.rules[1]).toMatchObject({ id: "attention", labelName: "Needs attention", labelColor: "pink" });

    // Older trial JSON with sourceLabelEnabled / attentionLabel* fields
    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify({
      enabled: true,
      sourceLabelEnabled: false,
      sourceLabelName: "  Trial   Tag ",
      sourceLabelColor: "teal",
      attentionLabelEnabled: true,
      attentionLabelName: "Action Needed",
      attentionLabelColor: "amber",
      version: 4,
      updatedAt: "2026-12-21T07:00:00.000Z",
    }));
    expect(await (await request("GET")).json()).toEqual({
      enabled: true,
      rules: [
        { id: "source", builtin: true, enabled: false, labelName: "Trial Tag", labelColor: "teal", trigger: { kind: "source" } },
        { id: "attention", builtin: true, enabled: true, labelName: "Action Needed", labelColor: "amber", trigger: { kind: "inbox_attention" } },
      ],
      version: 4,
      updatedAt: "2026-12-21T07:00:00.000Z",
    });

    // Reset to clean default state
    desk.store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS));

    const baseRules = [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE];

    // Invalid payloads -> 400 bad_field
    const invalidBodies: Array<Record<string, unknown>> = [
      { enabled: "true", rules: baseRules, version: 0 },
      { enabled: true, rules: "not-a-list", version: 0 },
      { enabled: true, rules: [DEFAULT_SOURCE_RULE], version: 0 }, // missing attention builtin
      { enabled: true, rules: [DEFAULT_ATTENTION_RULE], version: 0 }, // missing source builtin
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: 123 }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: "   " }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: "a".repeat(41) }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: "Folio\nNext" }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: "Folio\u0007Bell" }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelName: "Folio\u007fDel" }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelColor: "purple" }, DEFAULT_ATTENTION_RULE], version: 0 },
      { enabled: true, rules: [{ ...DEFAULT_SOURCE_RULE, labelColor: "#ff00aa" }, DEFAULT_ATTENTION_RULE], version: 0 },
      // Duplicate label name (case-insensitive)
      { enabled: true, rules: [DEFAULT_SOURCE_RULE, { ...DEFAULT_ATTENTION_RULE, labelName: "  folio " }], version: 0 },
      // Duplicate trigger
      {
        enabled: true,
        rules: [
          ...baseRules,
          { builtin: false, enabled: true, labelName: "Urgent 1", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
          { builtin: false, enabled: true, labelName: "Urgent 2", labelColor: "red", trigger: { kind: "priority", priority: "urgent" } },
        ],
        version: 0,
      },
      // Invalid custom trigger
      {
        enabled: true,
        rules: [
          ...baseRules,
          { builtin: false, enabled: true, labelName: "None", labelColor: "sky", trigger: { kind: "priority", priority: "none" } },
        ],
        version: 0,
      },
      // Invalid custom ID / builtin spoof
      {
        enabled: true,
        rules: [
          ...baseRules,
          { id: "bad id!", builtin: false, enabled: true, labelName: "Urgent", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
        ],
        version: 0,
      },
      { enabled: true, rules: baseRules, version: -1 },
      { enabled: true, rules: baseRules, version: 1.5 },
    ];
    for (const body of invalidBodies) {
      const rejected = await request("PATCH", body);
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
    }

    // Rule limit (> 20) -> 400 bad_field
    const tooManyRules = [
      ...baseRules,
      ...Array.from({ length: MAX_PASEO_WORKSPACE_LABEL_RULES - 1 }, (_, i) => ({
        builtin: false,
        enabled: true,
        labelName: `Rule ${i}`,
        labelColor: "sky",
        trigger: { kind: "task_type", taskTypeId: `tt_${i}` },
      })),
    ];
    const overLimit = await request("PATCH", { enabled: true, rules: tooManyRules, version: 0 });
    expect(overLimit.status).toBe(400);
    expect(await overLimit.json()).toMatchObject({ error: { code: "bad_field" } });

    // Unknown task_type -> 400 bad_task_type
    const unknownType = await request("PATCH", {
      enabled: true,
      rules: [
        ...baseRules,
        { builtin: false, enabled: true, labelName: "Ghost", labelColor: "sky", trigger: { kind: "task_type", taskTypeId: "tt_missing" } },
      ],
      version: 0,
    });
    expect(unknownType.status).toBe(400);
    expect(await unknownType.json()).toMatchObject({ error: { code: "bad_task_type" } });

    // Disable a task type (tt_chore) -> adding NEW rule referencing it returns 400 task_type_disabled
    const disableRes = await desk.app.request("http://localhost/api/task-types/tt_chore", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    }));
    expect(disableRes.status).toBe(200);
    const disabledNew = await request("PATCH", {
      enabled: true,
      rules: [
        ...baseRules,
        { builtin: false, enabled: true, labelName: "Chore", labelColor: "teal", trigger: { kind: "task_type", taskTypeId: "tt_chore" } },
      ],
      version: 0,
    });
    expect(disabledNew.status).toBe(400);
    expect(await disabledNew.json()).toMatchObject({ error: { code: "task_type_disabled" } });

    // Valid save with custom rules (omitting id generates wlr_*) -> version 1
    const saved1Res = await request("PATCH", {
      enabled: true,
      rules: [
        { id: "source", builtin: true, enabled: true, labelName: "  Custom   Folio  ", labelColor: "sky", trigger: { kind: "source" } },
        { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } },
        { builtin: false, enabled: true, labelName: "Bug", labelColor: "red", trigger: { kind: "task_type", taskTypeId: "tt_bug" } },
        { builtin: false, enabled: true, labelName: "Urgent", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
        { builtin: false, enabled: false, labelName: "Timed wait", labelColor: "violet", trigger: { kind: "workflow_state", workflowState: "waiting_timer" } },
      ],
      version: 0,
    });
    expect(saved1Res.status).toBe(200);
    const saved1 = (await saved1Res.json()) as PaseoWorkspaceLabelSettings;
    expect(Object.keys(saved1).sort()).toEqual(["enabled", "rules", "updatedAt", "version"]);
    expect(saved1.version).toBe(1);
    expect(saved1.rules).toHaveLength(5);
    expect(saved1.rules[0]).toMatchObject({ id: "source", builtin: true, labelName: "Custom Folio", labelColor: "sky" });
    expect(saved1.rules[2]!.id).toMatch(/^wlr_/);
    expect(saved1.rules[2]!.builtin).toBe(false);

    // Disable tt_bug AFTER saving rule -> existing saved rule referencing disabled tt_bug CAN still be edited/saved!
    expect((await desk.app.request("http://localhost/api/task-types/tt_bug", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    }))).status).toBe(200);

    // Stale version -> 409 conflict
    const stale = await request("PATCH", { enabled: false, rules: saved1.rules, version: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "conflict" } });

    // Edit labelName/color on already-saved disabled task_type rule -> succeeds (version 2)
    const updatedRules: PaseoWorkspaceLabelRule[] = saved1.rules.map((r) => (
      r.trigger.kind === "task_type" ? { ...r, labelName: "Defect", labelColor: "amber" } : r
    ));
    const saved2Res = await request("PATCH", { enabled: true, rules: updatedRules, version: 1 });
    expect(saved2Res.status).toBe(200);
    const saved2 = (await saved2Res.json()) as PaseoWorkspaceLabelSettings;
    expect(saved2.version).toBe(2);
    expect(saved2.rules.find((r) => r.trigger.kind === "task_type")).toMatchObject({ labelName: "Defect", labelColor: "amber" });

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
    expect(await persisted.json()).toEqual(saved2);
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
