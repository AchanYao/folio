import type { ConnectionRow, StageRunRow } from "../db.js";

export function sameEndpoint(run: StageRunRow, connection: ConnectionRow | null): connection is ConnectionRow {
  // Legacy bindings predate endpoint generations and only belong to unretargeted connections.
  return connection !== null
    && run.connection_id === connection.id
    && (run.paseo_endpoint_generation ?? 0) === connection.endpoint_generation;
}
