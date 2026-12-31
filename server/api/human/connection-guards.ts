import { httpError } from "../../errors.js";
import type { ConnectionRow } from "../../store/connections.js";
import type { FolioStore } from "../../store/index.js";

export function requireConnection(store: FolioStore, id: string): ConnectionRow {
  const row = store.connections.getConnection(id);
  if (!row) throw httpError(404, "not_found", "connection.not_found");
  return row;
}

export function requirePaseoConnection(store: FolioStore, id: string): ConnectionRow {
  const row = requireConnection(store, id);
  if (row.driver_type !== "paseo") {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }
  return row;
}
