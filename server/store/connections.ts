import type Database from "better-sqlite3";
import type { ModelCatalogProvider, ModelCatalogSnapshot, PaseoAgentProfileSummary } from "@shared/dto/connection.js";
import { isExecutionDriverType, type ExecutionDriverType } from "@shared/dto/execution-driver.js";
import { httpError } from "../errors.js";

export type ConnectionRow = {
  id: string;
  name: string;
  url: string;
  transport: string;
  driver_type: ExecutionDriverType;
  driver_config_json: string;
  relay_security: string | null;
  watch_enabled: number;
  inject_folio_mcp: number;
  allow_human_permission_proxy: number;
  system_prompt: string;
  default_chat_cwd: string;
  server_id: string | null;
  endpoint_generation: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

export type ObservationRow = {
  connection_id: string;
  agent_id: string;
  payload_json: string;
  observed_at: string;
};

export type ConnectionsStoreHooks = {
  transaction<T>(fn: () => T): T;
  reconcileConnectionObservations(connectionId: string, agentIds?: readonly string[]): void;
  listOpenRunTaskIds(connectionId: string): string[];
  reconcileTasks(taskIds: readonly string[]): void;
};

export class ConnectionsStore {
  constructor(
    private readonly db: Database.Database,
    private readonly hooks?: ConnectionsStoreHooks,
  ) {}

  listConnections(): ConnectionRow[] {
    return this.db.prepare("SELECT * FROM connections ORDER BY sort_order ASC, created_at ASC, id ASC").all() as ConnectionRow[];
  }

  listPaseoConnections(): ConnectionRow[] {
    return this.db.prepare("SELECT * FROM connections WHERE driver_type = 'paseo' ORDER BY sort_order ASC, created_at ASC, id ASC").all() as ConnectionRow[];
  }

  getConnection(id: string): ConnectionRow | null {
    return (this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as ConnectionRow | undefined) ?? null;
  }

  insertConnection(row: Omit<ConnectionRow, "sort_order" | "driver_type" | "driver_config_json" | "allow_human_permission_proxy" | "default_chat_cwd"> & Partial<Pick<ConnectionRow, "sort_order" | "driver_type" | "driver_config_json" | "allow_human_permission_proxy" | "default_chat_cwd">>): void {
    const driverType = row.driver_type ?? "paseo";
    if (!isExecutionDriverType(driverType)) throw new Error("Unknown execution driver");
    const allowHumanPermissionProxy = row.allow_human_permission_proxy ? 1 : 0;
    const defaultChatCwd = row.default_chat_cwd ?? "";
    const insert = () => {
      const sortOrder = row.sort_order
        ?? (this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM connections").get() as { next_order: number }).next_order;
      this.db
        .prepare(
          "INSERT INTO connections(id, name, url, transport, relay_security, watch_enabled, inject_folio_mcp, allow_human_permission_proxy, system_prompt, default_chat_cwd, server_id, endpoint_generation, sort_order, created_at, updated_at, driver_type, driver_config_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          row.id,
          row.name,
          row.url,
          row.transport,
          row.relay_security,
          row.watch_enabled,
          row.inject_folio_mcp,
          allowHumanPermissionProxy,
          row.system_prompt,
          defaultChatCwd,
          row.server_id,
          row.endpoint_generation,
          sortOrder,
          row.created_at,
          row.updated_at,
          driverType,
          row.driver_config_json ?? "{}",
        );
    };
    if (row.sort_order === undefined) this.db.transaction(insert).immediate();
    else insert();
  }

  reorderConnections(connectionIds: readonly string[], updatedAt: string): ConnectionRow[] {
    if (!Array.isArray(connectionIds)) {
      throw httpError(400, "bad_field", "connection.reorder_invalid");
    }
    const seen = new Set<string>();
    for (const id of connectionIds) {
      if (typeof id !== "string" || id.length === 0 || id.trim() !== id || seen.has(id)) {
        throw httpError(400, "bad_field", "connection.reorder_invalid");
      }
      seen.add(id);
    }
    return this.db.transaction(() => {
      const current = this.listConnections();
      if (connectionIds.length !== current.length || !current.every((row) => seen.has(row.id))) {
        throw httpError(409, "conflict", "connection.reorder_stale");
      }
      const byId = new Map(current.map((row) => [row.id, row]));
      const update = this.db.prepare("UPDATE connections SET sort_order = ?, updated_at = ? WHERE id = ?");
      connectionIds.forEach((id, index) => {
        if (byId.get(id)!.sort_order !== index) {
          update.run(index, updatedAt, id);
        }
      });
      return this.listConnections();
    }).immediate();
  }

  updateConnection(
    id: string,
    patch: {
      name?: string;
      url?: string;
      transport?: string;
      relay_security?: string | null;
      watch_enabled?: number;
      inject_folio_mcp?: number;
      allow_human_permission_proxy?: number;
      driver_config_json?: string;
      system_prompt?: string;
      default_chat_cwd?: string;
      server_id?: string | null;
      endpoint_generation?: number;
      updated_at: string;
    },
  ): void {
    const current = this.getConnection(id);
    if (!current) return;
    const nextGeneration = patch.endpoint_generation ?? current.endpoint_generation;
    const nextAllowProxy = nextGeneration !== current.endpoint_generation
      ? 0
      : (patch.allow_human_permission_proxy ?? current.allow_human_permission_proxy);
    const runUpdate = () => {
      this.db
        .prepare(
          "UPDATE connections SET name = ?, url = ?, transport = ?, relay_security = ?, watch_enabled = ?, inject_folio_mcp = ?, allow_human_permission_proxy = ?, system_prompt = ?, default_chat_cwd = ?, server_id = ?, endpoint_generation = ?, updated_at = ?, driver_config_json = ? WHERE id = ?",
        )
        .run(
          patch.name ?? current.name,
          patch.url ?? current.url,
          patch.transport ?? current.transport,
          patch.relay_security === undefined ? current.relay_security : patch.relay_security,
          patch.watch_enabled ?? current.watch_enabled,
          patch.inject_folio_mcp ?? current.inject_folio_mcp,
          nextAllowProxy,
          patch.system_prompt ?? current.system_prompt,
          patch.default_chat_cwd ?? current.default_chat_cwd,
          patch.server_id === undefined ? current.server_id : patch.server_id,
          nextGeneration,
          patch.updated_at,
          patch.driver_config_json ?? current.driver_config_json,
          id,
        );
    };
    if (nextGeneration !== current.endpoint_generation) {
      const tx = this.db.transaction(() => {
        runUpdate();
        this.db.prepare("DELETE FROM paseo_workspace_label_state WHERE connection_id = ? AND endpoint_generation <> ?").run(id, nextGeneration);
        this.db.prepare("DELETE FROM paseo_workspace_title_state WHERE connection_id = ? AND endpoint_generation <> ?").run(id, nextGeneration);
      });
      tx();
    } else {
      runUpdate();
    }
  }

  deleteConnection(id: string): void {
    const run = () => {
      const taskIds = this.hooks?.listOpenRunTaskIds(id) ?? [];
      const now = new Date().toISOString();
      this.db.prepare("UPDATE workflow_templates SET catalog_connection_id = NULL, version = version + 1, updated_at = ? WHERE catalog_connection_id = ?").run(now, id);
      this.db.prepare("DELETE FROM paseo_workspace_label_state WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM paseo_workspace_title_state WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
      if (taskIds.length > 0) this.hooks?.reconcileTasks(taskIds);
    };
    if (this.hooks) this.hooks.transaction(run);
    else this.db.transaction(run).immediate();
  }

  replaceObservations(connectionId: string, rows: ObservationRow[]): void {
    const run = () => {
      this.db.prepare("DELETE FROM agent_observations WHERE connection_id = ?").run(connectionId);
      const insert = this.db.prepare(
        "INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) insert.run(row.connection_id, row.agent_id, row.payload_json, row.observed_at);
      this.hooks?.reconcileConnectionObservations(connectionId);
    };
    if (this.hooks) this.hooks.transaction(run);
    else this.db.transaction(run)();
  }

  /**
   * Incremental snapshot write. No change means no SQL and no transaction;
   * otherwise only the named rows are upserted or deleted.
   */
  syncObservations(connectionId: string, change: { upserts: ObservationRow[]; deleteAgentIds: string[] }): void {
    if (change.upserts.length === 0 && change.deleteAgentIds.length === 0) return;
    const run = () => {
      if (change.upserts.length > 0) {
        const upsert = this.db.prepare(
          `INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(connection_id, agent_id) DO UPDATE SET payload_json = excluded.payload_json, observed_at = excluded.observed_at`,
        );
        for (const row of change.upserts) upsert.run(row.connection_id, row.agent_id, row.payload_json, row.observed_at);
      }
      if (change.deleteAgentIds.length > 0) {
        const remove = this.db.prepare("DELETE FROM agent_observations WHERE connection_id = ? AND agent_id = ?");
        for (const agentId of change.deleteAgentIds) remove.run(connectionId, agentId);
      }
      const affectedAgents = [...new Set([...change.upserts.map((r) => r.agent_id), ...change.deleteAgentIds])];
      this.hooks?.reconcileConnectionObservations(connectionId, affectedAgents);
    };
    if (this.hooks) this.hooks.transaction(run);
    else this.db.transaction(run)();
  }

  listObservations(connectionId: string): ObservationRow[] {
    return this.db
      .prepare("SELECT * FROM agent_observations WHERE connection_id = ?")
      .all(connectionId) as ObservationRow[];
  }

  getObservation(connectionId: string, agentId: string): ObservationRow | null {
    return (this.db
      .prepare("SELECT * FROM agent_observations WHERE connection_id = ? AND agent_id = ?")
      .get(connectionId, agentId) as ObservationRow | undefined) ?? null;
  }

  listObservedAgentConnectionIds(agentId: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT connection_id FROM agent_observations WHERE agent_id = ?")
      .all(agentId) as Array<{ connection_id: string }>;
    return rows.map((row) => row.connection_id);
  }

  clearObservations(connectionId: string): void {
    const run = () => {
      this.db.prepare("DELETE FROM agent_observations WHERE connection_id = ?").run(connectionId);
      this.hooks?.reconcileConnectionObservations(connectionId);
    };
    if (this.hooks) this.hooks.transaction(run);
    else run();
  }

  /**
   * Number this fetch before the host call. A later success stores a higher
   * seq and an earlier success must not overwrite it; a later failure stores
   * nothing, so the earlier success can still land.
   */
  reserveModelCatalogFetch(connectionId: string, endpointGeneration: number): number | null {
    return this.db.transaction(() => {
      const connection = this.getConnection(connectionId);
      if (!connection || connection.endpoint_generation !== endpointGeneration) return null;
      const existing = this.db.prepare(
        "SELECT endpoint_generation FROM connection_model_catalogs WHERE connection_id = ?",
      ).get(connectionId) as { endpoint_generation: number } | undefined;
      if (!existing) {
        this.db.prepare(
          `INSERT INTO connection_model_catalogs(connection_id, endpoint_generation, providers_json, fetched_at, source_seq, issued_seq)
           VALUES (?, ?, NULL, NULL, 0, 0)`,
        ).run(connectionId, endpointGeneration);
      } else if (existing.endpoint_generation !== endpointGeneration) {
        this.db.prepare(
          `UPDATE connection_model_catalogs
           SET endpoint_generation = ?, providers_json = NULL, profiles_json = NULL, fetched_at = NULL, source_seq = 0, issued_seq = 0
           WHERE connection_id = ?`,
        ).run(endpointGeneration, connectionId);
      }
      const row = this.db.prepare(
        `UPDATE connection_model_catalogs
         SET issued_seq = issued_seq + 1
         WHERE connection_id = ? AND endpoint_generation = ?
         RETURNING issued_seq`,
      ).get(connectionId, endpointGeneration) as { issued_seq: number } | undefined;
      return row?.issued_seq ?? null;
    }).immediate();
  }

  saveModelCatalog(input: {
    connectionId: string;
    endpointGeneration: number;
    seq: number;
    providers: ModelCatalogProvider[];
    profiles?: PaseoAgentProfileSummary[];
    fetchedAt: string;
  }): boolean {
    return this.db.transaction(() => {
      const connection = this.getConnection(input.connectionId);
      if (!connection || connection.endpoint_generation !== input.endpointGeneration) return false;
      const info = this.db.prepare(
        `UPDATE connection_model_catalogs
         SET providers_json = ?, profiles_json = ?, fetched_at = ?, source_seq = ?
         WHERE connection_id = ? AND endpoint_generation = ? AND source_seq <= ?`,
      ).run(
        JSON.stringify(input.providers),
        input.profiles === undefined ? null : JSON.stringify(input.profiles),
        input.fetchedAt,
        input.seq,
        input.connectionId,
        input.endpointGeneration,
        input.seq,
      );
      return info.changes === 1;
    }).immediate();
  }

  getModelCatalog(connectionId: string): ModelCatalogSnapshot | null {
    const connection = this.getConnection(connectionId);
    if (!connection) return null;
    const row = this.db.prepare(
      "SELECT endpoint_generation, providers_json, profiles_json, fetched_at FROM connection_model_catalogs WHERE connection_id = ?",
    ).get(connectionId) as { endpoint_generation: number; providers_json: string | null; profiles_json: string | null; fetched_at: string | null } | undefined;
    if (!row || row.providers_json == null || row.fetched_at == null) return null;
    if (row.endpoint_generation !== connection.endpoint_generation) return null;
    let providers: unknown;
    try {
      providers = JSON.parse(row.providers_json);
    } catch {
      return null;
    }
    if (!Array.isArray(providers)) return null;
    const snapshot: ModelCatalogSnapshot = { providers: providers as ModelCatalogProvider[], fetchedAt: row.fetched_at };
    if (row.profiles_json != null) {
      try {
        const profiles: unknown = JSON.parse(row.profiles_json);
        if (Array.isArray(profiles)) snapshot.profiles = profiles as PaseoAgentProfileSummary[];
      } catch {
        // Keep the provider catalog usable when only the profile sidecar is malformed.
      }
    }
    return snapshot;
  }

  clearModelCatalog(connectionId: string): void {
    this.db.prepare("DELETE FROM connection_model_catalogs WHERE connection_id = ?").run(connectionId);
  }
}
