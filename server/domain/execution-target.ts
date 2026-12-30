import type { ExecutionDriverType } from "@shared/dto/execution-driver.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";

export function driverTypeOf(run: Pick<StageRunRow, "driver_type">): ExecutionDriverType {
  return run.driver_type ?? "paseo";
}

export function isPaseoRun(run: Pick<StageRunRow, "driver_type">): boolean {
  return driverTypeOf(run) === "paseo";
}

export function connectionDriverType(store: FolioStore, connectionId: string | null | undefined): ExecutionDriverType {
  return (connectionId ? store.connections.getConnection(connectionId)?.driver_type : undefined) ?? "paseo";
}
