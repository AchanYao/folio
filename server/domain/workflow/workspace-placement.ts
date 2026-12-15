import type { StageRunRow } from "../../store/stage-runs.js";
import { workspaceOriginCwd } from "../workflow-archive.js";

// Where a (re)spawned stage agent should live. Shared by the engine and the model
// switch collaborators so a respawn records the same workspace fields as a first spawn.
export type WorkspacePlacement =
  | { mode: "local" }
  | { mode: "branch-off" }
  | { mode: "reuse"; workspaceId: string; connectionId: string; endpointGeneration: number; plain?: true }
  | { mode: "unverified"; error: string; unreachable: boolean }
  | { mode: "fail"; error: string; workspaceInvalid?: true };

export function workspaceSpawnFields(run: StageRunRow, placement: WorkspacePlacement, nonce: string, cwd: string, recordCreation = true) {
  if (placement.mode !== "reuse" && recordCreation) return { workspace_creation_nonce: nonce, cwd };
  if (placement.mode !== "reuse") return { workspace_creation_nonce: null, cwd };
  const retainsOrigin = run.workspace_created_by_folio === 1 && run.paseo_workspace_id === placement.workspaceId
    && run.connection_id === placement.connectionId && (run.paseo_endpoint_generation ?? 0) === placement.endpointGeneration;
  return { workspace_creation_nonce: null, workspace_creation_cwd: retainsOrigin ? workspaceOriginCwd(run) : null };
}