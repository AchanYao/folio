import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import type { ModelCandidate } from "@shared/dto/connection.js";
import type { FolioStore } from "../store/index.js";
import type { ProjectRow } from "../store/tasks.js";
import type { CatalogProject, SetupTaskPaseoPort } from "./ports/paseo.js";
import { isTempWorktreePath } from "./ports/paseo-helpers.js";

export type ResolvedTaskEnv = {
  connectionId: string | null;
  cwd: string | null;
  candidates: ModelCandidate[];
};

/** Read-only host, directory, and model probe shared by setup tasks and automatic dispatch. */
export async function resolveTaskEnv(
  store: FolioStore,
  bridge: SetupTaskPaseoPort,
  project: ProjectRow | null,
  explicit: { connectionId?: string; cwd?: string; modelCandidates?: ModelCandidate[] },
): Promise<ResolvedTaskEnv> {
  const connectionId = pickConnection(store, bridge, explicit.connectionId, project?.default_connection_id ?? null);
  const explicitModels = explicit.modelCandidates ?? [];
  const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
  const cwdGiven = explicit.cwd?.trim() || (project?.default_cwd ?? "").trim();
  const cachedModels = stored?.providers.some((provider) => provider.enabled && provider.models.length > 0) ?? false;
  const needModels = explicitModels.length === 0 && !cachedModels;
  let projects: CatalogProject[] = [];
  if (connectionId && bridge.isLive(connectionId) && (needModels || !cwdGiven)) {
    try {
      projects = (await bridge.listCatalog(connectionId)).projects ?? [];
    } catch {
      projects = [];
    }
  }
  const catalog = connectionId ? store.connections.getModelCatalog(connectionId) ?? stored : stored;
  const cwd = cwdGiven || projectRoot(projects) || observedCwd(store, connectionId);
  const candidates = explicitModels.length > 0 ? explicitModels : catalogModel(catalog);
  return { connectionId, cwd: cwd || null, candidates };
}

export function pickConnection(store: FolioStore, bridge: SetupTaskPaseoPort, explicit: string | undefined, fallbackId: string | null): string | null {
  const connections = store.connections.listConnections();
  const requested = explicit?.trim();
  if (requested) return connections.some((item) => item.id === requested) ? requested : null;
  if (fallbackId && connections.some((item) => item.id === fallbackId)) return fallbackId;
  return connections.find((item) => bridge.isLive(item.id))?.id ?? connections[0]?.id ?? null;
}

function projectRoot(projects: CatalogProject[]): string | null {
  return projects.find((project) => project.rootPath.trim() && !isTempWorktreePath(project.rootPath))?.rootPath ?? null;
}

function observedCwd(store: FolioStore, connectionId: string | null): string | null {
  if (!connectionId) return null;
  for (const row of store.connections.listObservations(connectionId)) {
    try {
      const payload: unknown = JSON.parse(row.payload_json);
      const cwd = payload && typeof payload === "object" && "cwd" in payload && typeof payload.cwd === "string" ? payload.cwd.trim() : "";
      if (cwd && !isTempWorktreePath(cwd)) return cwd;
    } catch {
      continue;
    }
  }
  return null;
}

export function catalogModel(catalog: { providers: Array<{ id: string; enabled: boolean; models: Array<{ id: string }> }> } | null): ModelCandidate[] {
  const provider = catalog?.providers.find((item) => item.enabled && item.models.length > 0);
  const model = provider?.models[0];
  if (!provider || !model) return [];
  const candidate: ModelCandidate = { provider: `${provider.id}/${model.id}`, modeId: null, thinkingOptionId: null };
  if (provider.id === "omp") {
    const modeId = getUnattendedModeId("omp");
    if (typeof modeId === "string" && modeId.trim()) candidate.modeId = modeId;
  }
  return [candidate];
}