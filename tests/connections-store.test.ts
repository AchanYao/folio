import { afterEach, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { ConnectionsStore, type ConnectionRow, type ObservationRow } from "../server/store/connections.js";
import type { ModelCatalogProvider } from "../shared/dto/connection.js";

const open: FolioStore[] = [];

afterEach(() => {
  while (open.length) open.pop()?.close();
});

function deskWith(mode: "mounted" | "direct"): { desk: FolioStore; connections: ConnectionsStore } {
  const desk = new FolioStore(":memory:");
  open.push(desk);
  return { desk, connections: mode === "mounted" ? desk.connections : new ConnectionsStore(desk.db) };
}

const removedMethods = [
  "listConnections",
  "getConnection",
  "insertConnection",
  "updateConnection",
  "deleteConnection",
  "replaceObservations",
  "syncObservations",
  "listObservations",
  "getObservation",
  "clearObservations",
  "reserveModelCatalogFetch",
  "saveModelCatalog",
  "getModelCatalog",
  "clearModelCatalog",
] as const;

function connection(id: string, createdAt: string, sortOrder = 0): ConnectionRow {
  return {
    id,
    name: id,
    url: `ws://127.0.0.1/${id}`,
    transport: "direct",
    driver_type: "paseo",
    driver_config_json: "{}",
    relay_security: "protected",
    watch_enabled: 0,
    inject_folio_mcp: 1,
    allow_human_permission_proxy: 0,
    system_prompt: "",
    default_chat_cwd: "",
    server_id: "srv_old",
    endpoint_generation: 0,
    sort_order: sortOrder,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function observation(connectionId: string, agentId: string, payload: string): ObservationRow {
  return { connection_id: connectionId, agent_id: agentId, payload_json: payload, observed_at: "2026-01-01T00:00:00.000Z" };
}

function queryCounts(desk: FolioStore): { insert: number; update: number; delete: number } {
  const snapshot = desk.observability.registry.snapshot();
  const count = (op: string) => snapshot["folio_db_queries_total"]?.series.find((entry) => entry.labels.op === op)?.value ?? 0;
  return { insert: count("insert"), update: count("update"), delete: count("delete") };
}

function provider(id: string): ModelCatalogProvider {
  return { id, label: id, enabled: true, status: "ready", modes: [], models: [{ id, label: id }] };
}

function insertTemplate(desk: FolioStore, id: string, catalogConnectionId: string): void {
  desk.db.prepare(
    "INSERT INTO workflow_templates(id, name, catalog_connection_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, id, catalogConnectionId, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
}

function catalogRow(desk: FolioStore, connectionId: string) {
  return desk.db.prepare(
    "SELECT endpoint_generation, providers_json, fetched_at, source_seq, issued_seq FROM connection_model_catalogs WHERE connection_id = ?",
  ).get(connectionId) as {
    endpoint_generation: number;
    providers_json: string | null;
    fetched_at: string | null;
    source_seq: number;
    issued_seq: number;
  } | undefined;
}

it("keeps connections and observations on ConnectionsStore, including the FolioStore mount", () => {
  const mounted = deskWith("mounted");
  const direct = new ConnectionsStore(mounted.desk.db);
  for (const name of removedMethods) expect(name in mounted.desk).toBe(false);

  const older = connection("con_older", "2026-01-01T00:00:00.000Z", 0);
  const newer = connection("con_newer", "2026-01-01T00:00:01.000Z", 1);
  direct.insertConnection(older);
  mounted.connections.insertConnection(newer);
  expect(direct.listConnections()).toEqual([older, newer]);
  expect(mounted.connections.getConnection(older.id)).toEqual(older);
  expect(direct.getConnection("missing")).toBeNull();

  mounted.connections.updateConnection(older.id, { name: "改名", updated_at: "2026-01-02T00:00:00.000Z" });
  mounted.connections.updateConnection("missing", { name: "忽略", updated_at: "2026-01-02T00:00:00.000Z" });
  const renamed = direct.getConnection(older.id);
  expect(renamed).toMatchObject({ name: "改名", url: older.url, relay_security: "protected", server_id: "srv_old", updated_at: "2026-01-02T00:00:00.000Z" });
  direct.updateConnection(older.id, { relay_security: null, server_id: null, updated_at: "2026-01-03T00:00:00.000Z" });
  expect(mounted.connections.getConnection(older.id)).toMatchObject({ relay_security: null, server_id: null, name: "改名" });

  const first = observation(older.id, "agt_1", "{\"n\":1}");
  const second = observation(older.id, "agt_2", "{\"n\":2}");
  direct.replaceObservations(older.id, [first, second]);
  expect(mounted.connections.listObservations(older.id)).toEqual([first, second]);
  expect(direct.getObservation(older.id, "agt_1")).toEqual(first);
  expect(mounted.connections.getObservation(older.id, "missing")).toBeNull();
  expect(() => direct.replaceObservations(older.id, [first, { ...first, payload_json: "{\"n\":9}" }])).toThrow();
  expect(mounted.connections.listObservations(older.id)).toEqual([first, second]);
  mounted.connections.replaceObservations(newer.id, [observation(newer.id, "agt_9", "{}")]);
  direct.clearObservations(older.id);
  expect(direct.listObservations(older.id)).toEqual([]);
  expect(mounted.connections.getObservation(newer.id, "agt_9")?.agent_id).toBe("agt_9");

  insertTemplate(mounted.desk, "tpl_1", newer.id);
  direct.deleteConnection(newer.id);
  direct.deleteConnection("missing");
  expect(mounted.connections.getConnection(newer.id)).toBeNull();
  expect(direct.getConnection(older.id)?.id).toBe(older.id);
  expect(mounted.connections.listObservations(newer.id)).toEqual([]);
  const template = mounted.desk.db.prepare("SELECT catalog_connection_id FROM workflow_templates WHERE id = ?").get("tpl_1") as { catalog_connection_id: string | null };
  expect(template.catalog_connection_id).toBeNull();
});

it("syncs observations incrementally: no-op is zero SQL, upserts touch only changed rows, deletes are per agent", () => {
  const { desk, connections: direct } = deskWith("direct");
  const row = connection("con_sync", "2026-01-01T00:00:00.000Z");
  direct.insertConnection(row);
  const first = observation(row.id, "agt_1", "{\"n\":1}");
  const second = observation(row.id, "agt_2", "{\"n\":2}");

  const before = queryCounts(desk);
  direct.syncObservations(row.id, { upserts: [], deleteAgentIds: [] });
  expect(queryCounts(desk)).toEqual(before);

  direct.syncObservations(row.id, { upserts: [first, second], deleteAgentIds: [] });
  expect(queryCounts(desk)).toEqual({ ...before, insert: before.insert + 2 });
  expect(direct.listObservations(row.id)).toHaveLength(2);

  const afterInsert = queryCounts(desk);
  direct.syncObservations(row.id, { upserts: [], deleteAgentIds: [] });
  expect(queryCounts(desk)).toEqual(afterInsert);

  const updated = { ...first, payload_json: "{\"n\":10}", observed_at: "2026-01-02T00:00:00.000Z" };
  direct.syncObservations(row.id, { upserts: [updated], deleteAgentIds: [] });
  expect(direct.listObservations(row.id)).toEqual([updated, second]);
  const afterUpdate = queryCounts(desk);
  expect(afterUpdate.insert).toBe(afterInsert.insert + 1);
  expect(afterUpdate.delete).toBe(afterInsert.delete);

  direct.syncObservations(row.id, { upserts: [], deleteAgentIds: ["agt_1"] });
  expect(direct.listObservations(row.id)).toEqual([second]);
  expect(queryCounts(desk).delete).toBe(afterUpdate.delete + 1);

  direct.syncObservations(row.id, { upserts: [], deleteAgentIds: ["agt_2"] });
  expect(direct.listObservations(row.id)).toEqual([]);
});

it("reserves catalog fetches and rejects stale or mismatched writes from either entry", () => {
  const { desk, connections: direct } = deskWith("direct");
  const mounted = desk.connections;
  const row = connection("con_cat", "2026-01-01T00:00:00.000Z");
  direct.insertConnection(row);
  const saved = provider("grok");
  const fetchedAt = "2026-01-04T00:00:00.000Z";

  expect(direct.reserveModelCatalogFetch("missing", 0)).toBeNull();
  expect(mounted.reserveModelCatalogFetch(row.id, 4)).toBeNull();
  expect(catalogRow(desk, row.id)).toBeUndefined();
  expect(direct.saveModelCatalog({ connectionId: row.id, endpointGeneration: 0, seq: 1, providers: [saved], fetchedAt })).toBe(false);
  expect(direct.getModelCatalog(row.id)).toBeNull();

  expect(desk.transaction(() => mounted.reserveModelCatalogFetch(row.id, 0))).toBe(1);
  expect(direct.reserveModelCatalogFetch(row.id, 0)).toBe(2);
  expect(catalogRow(desk, row.id)).toMatchObject({ endpoint_generation: 0, providers_json: null, source_seq: 0, issued_seq: 2 });
  expect(mounted.getModelCatalog(row.id)).toBeNull();

  expect(direct.saveModelCatalog({ connectionId: row.id, endpointGeneration: 9, seq: 2, providers: [saved], fetchedAt })).toBe(false);
  expect(desk.transaction(() => direct.saveModelCatalog({
    connectionId: row.id,
    endpointGeneration: 0,
    seq: 2,
    providers: [saved],
    fetchedAt,
  }))).toBe(true);
  expect(mounted.saveModelCatalog({
    connectionId: row.id,
    endpointGeneration: 0,
    seq: 1,
    providers: [provider("stale")],
    fetchedAt: "2026-01-05T00:00:00.000Z",
  })).toBe(false);
  expect(direct.getModelCatalog(row.id)).toEqual({ providers: [saved], fetchedAt });
  expect(catalogRow(desk, row.id)?.source_seq).toBe(2);

  mounted.updateConnection(row.id, { endpoint_generation: 3, updated_at: "2026-01-06T00:00:00.000Z" });
  expect(direct.getModelCatalog(row.id)).toBeNull();
  expect(mounted.reserveModelCatalogFetch(row.id, 3)).toBe(1);
  expect(catalogRow(desk, row.id)).toMatchObject({ endpoint_generation: 3, providers_json: null, fetched_at: null, source_seq: 0, issued_seq: 1 });
  expect(direct.saveModelCatalog({ connectionId: row.id, endpointGeneration: 3, seq: 1, providers: [saved], fetchedAt })).toBe(true);

  desk.db.prepare("UPDATE connection_model_catalogs SET providers_json = ? WHERE connection_id = ?").run("{", row.id);
  expect(mounted.getModelCatalog(row.id)).toBeNull();
  desk.db.prepare("UPDATE connection_model_catalogs SET providers_json = ? WHERE connection_id = ?").run("{\"id\":\"not-a-list\"}", row.id);
  expect(direct.getModelCatalog(row.id)).toBeNull();

  mounted.clearModelCatalog(row.id);
  expect(direct.getModelCatalog(row.id)).toBeNull();
  expect(catalogRow(desk, row.id)).toBeUndefined();
});
