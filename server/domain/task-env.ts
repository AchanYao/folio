import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import { catalogRootKey } from "@shared/catalog-root.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@shared/default-project.js";
import type { ModelCandidate, PaseoAgentProfileSummary } from "@shared/dto/connection.js";
import { highestThinkingOptionId, preferredModeIdFromCatalog } from "@shared/model-thinking.js";
import type { FolioStore } from "../store/index.js";
import type { ProjectRow } from "../store/tasks.js";
import type { CatalogProject, PaseoCatalog, SetupTaskPaseoPort } from "./ports/paseo.js";
import { isTempWorktreePath } from "./ports/paseo-helpers.js";

export type ResolvedTaskEnv = {
  connectionId: string | null;
  cwd: string | null;
  candidates: ModelCandidate[];
};

type CatalogLike = {
  providers?: ReadonlyArray<{
    id: string;
    enabled: boolean;
    modes?: ReadonlyArray<{ id: string; isUnattended?: boolean }>;
    models: ReadonlyArray<{
      id: string;
      isDefault?: boolean;
      thinkingOptions?: ReadonlyArray<{ id: string }>;
    }>;
  }>;
};

/** Paseo agentProfiles first (Default first), then the host catalog's first enabled provider/default model. */
export function resolveAutoModelCandidates(
  profiles: readonly PaseoAgentProfileSummary[] | null | undefined,
  catalog: CatalogLike | null | undefined,
): ModelCandidate[] {
  const providers = catalog?.providers ?? [];
  const usable = (profiles ?? []).filter((profile) => profile.provider.trim() && profile.model?.trim());
  const isDefaultName = (name: string) => {
    const normalized = name.trim().toLowerCase();
    return normalized === "default" || normalized === "默认";
  };
  const ordered = [...usable.filter((profile) => isDefaultName(profile.name)), ...usable.filter((profile) => !isDefaultName(profile.name))];
  const seen = new Set<string>();
  const result: ModelCandidate[] = [];
  for (const profile of ordered) {
    const providerId = profile.provider.trim();
    const modelId = profile.model!.trim();
    const providerCatalog = providers.find((item) => item.id === providerId);
    const modelCatalog = providerCatalog?.models.find((item) => item.id === modelId);
    const modeId = profile.modeId?.trim() || preferredModeIdFromCatalog(providerCatalog) || getUnattendedModeId(providerId) || null;
    const thinkingOptionId = profile.thinkingOptionId?.trim() || highestThinkingOptionId(modelCatalog?.thinkingOptions);
    const candidate: ModelCandidate = { provider: `${providerId}/${modelId}`, modeId, thinkingOptionId };
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
    if (result.length >= 16) break;
  }
  if (result.length > 0) return result;
  const provider = providers.find((item) => item.enabled && item.models.length > 0);
  if (!provider) return [];
  const model = provider.models.find((item) => item.isDefault === true) ?? provider.models[0]!;
  return [{
    provider: `${provider.id}/${model.id}`,
    modeId: preferredModeIdFromCatalog(provider) || getUnattendedModeId(provider.id) || null,
    thinkingOptionId: highestThinkingOptionId(model.thinkingOptions),
  }];
}

/**
 * Resolves host, directory, and model candidates for setup tasks, direct runs,
 * and automatic dispatch. Zero-config directories prefer ~/.folio/tasks and
 * only fall back to non-Git Paseo directories; Git repositories and historical
 * observedCwds are never selected.
 */
export async function resolveTaskEnv(
  store: FolioStore,
  bridge: SetupTaskPaseoPort,
  project: ProjectRow | null,
  explicit: { connectionId?: string; cwd?: string; modelCandidates?: ModelCandidate[] },
): Promise<ResolvedTaskEnv> {
  const connections = store.connections.listConnections();
  const explicitId = explicit.connectionId?.trim() || "";
  const fallbackId = project?.default_connection_id?.trim() || "";
  const fallbackExists = Boolean(fallbackId && connections.some((item) => item.id === fallbackId));
  const locked = Boolean(explicitId || fallbackExists);
  const provisionalId = locked
    ? (explicitId ? (connections.some((item) => item.id === explicitId) ? explicitId : null) : fallbackId)
    : (connections.find((item) => bridge.isLive(item.id))?.id ?? connections[0]?.id ?? null);
  const explicitModels = explicit.modelCandidates ?? [];
  const projectDefaultCwd = (project?.default_cwd ?? "").trim();
  const compatibleProjectCwd = projectDefaultCwd
    && (!project?.default_connection_id || project.default_connection_id === provisionalId)
    ? projectDefaultCwd
    : "";
  let connectionId = provisionalId;
  let cwd: string | null = explicit.cwd?.trim() || compatibleProjectCwd || null;
  let fetched: PaseoCatalog | null = null;
  let catalog: CatalogLike | null;
  let profiles: readonly PaseoAgentProfileSummary[] | undefined;

  if (locked || cwd) {
    const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
    const cachedModels = stored?.providers.some((provider) => provider.enabled && provider.models.length > 0) ?? false;
    const needModels = explicitModels.length === 0 && (!stored || !cachedModels || stored.profiles === undefined);
    if (connectionId && bridge.isLive(connectionId) && (needModels || !cwd)) {
      try {
        fetched = await bridge.listCatalog(connectionId);
      } catch {
        fetched = null;
      }
    }
    const fresh = connectionId ? store.connections.getModelCatalog(connectionId) ?? stored : stored;
    catalog = fresh ?? fetched;
    profiles = fresh?.profiles ?? fetched?.profiles;
    if (!cwd) cwd = await resolveSingleHostCwd(store, bridge, connectionId, project, fetched?.projects ?? []);
  } else {
    const online = connections.filter((item) => bridge.isLive(item.id));
    if (online.length === 0) {
      connectionId = connections[0]?.id ?? null;
      const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
      catalog = stored;
      profiles = stored?.profiles;
    } else {
      const catalogs = new Map<string, PaseoCatalog | null>();
      let chosen: { id: string; cwd: string | null; fetched: PaseoCatalog | null } | null = null;
      for (const connection of online) {
        let item: PaseoCatalog | null;
        try {
          item = await bridge.listCatalog(connection.id);
        } catch {
          item = null;
        }
        catalogs.set(connection.id, item);
        const special = specialHostDirectory(item?.projects ?? [], project);
        if (special) {
          chosen = { id: connection.id, cwd: special.rootPath, fetched: item };
          break;
        }
      }
      if (!chosen && typeof bridge.ensureDefaultTaskDirectory === "function") {
        for (const connection of online) {
          let ensured: string | null;
          try {
            ensured = await bridge.ensureDefaultTaskDirectory(connection.id);
          } catch {
            ensured = null;
          }
          if (ensured && ensured.trim()) {
            chosen = { id: connection.id, cwd: ensured.trim(), fetched: catalogs.get(connection.id) ?? null };
            break;
          }
        }
      }
      if (!chosen) {
        let best: { id: string; cwd: string; tier: number; fetched: PaseoCatalog | null } | null = null;
        for (const connection of online) {
          const item = catalogs.get(connection.id) ?? null;
          const candidate = bestSafeDirectory(store, connection.id, item?.projects ?? []);
          if (candidate && (!best || candidate.tier < best.tier)) {
            best = { id: connection.id, cwd: candidate.cwd, tier: candidate.tier, fetched: item };
          }
        }
        chosen = best
          ? { id: best.id, cwd: best.cwd, fetched: best.fetched }
          : { id: online[0]!.id, cwd: null, fetched: catalogs.get(online[0]!.id) ?? null };
      }
      connectionId = chosen.id;
      cwd = chosen.cwd;
      fetched = chosen.fetched;
      const fresh = store.connections.getModelCatalog(connectionId);
      catalog = fresh ?? fetched;
      profiles = fresh?.profiles ?? fetched?.profiles;
    }
  }
  const candidates = explicitModels.length > 0 ? explicitModels : resolveAutoModelCandidates(profiles, catalog);
  return { connectionId, cwd: cwd || null, candidates };
}

async function resolveSingleHostCwd(
  store: FolioStore,
  bridge: SetupTaskPaseoPort,
  connectionId: string | null,
  project: ProjectRow | null,
  projects: CatalogProject[],
): Promise<string | null> {
  if (!connectionId) return null;
  const special = specialHostDirectory(projects, project);
  if (special) return special.rootPath;
  if (bridge.isLive(connectionId) && typeof bridge.ensureDefaultTaskDirectory === "function") {
    try {
      const ensured = await bridge.ensureDefaultTaskDirectory(connectionId);
      if (ensured && ensured.trim()) return ensured.trim();
    } catch {
      // fall through to non-Git safe directories
    }
  }
  return bestSafeDirectory(store, connectionId, projects)?.cwd ?? null;
}

function safeCatalogDirectory(project: CatalogProject): boolean {
  return (project.kind === "directory" || project.kind === "non_git")
    && Boolean(project.rootPath.trim())
    && !isTempWorktreePath(project.rootPath);
}

function defaultTasksPath(rootPath: string): boolean {
  const normalized = rootPath.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalized.endsWith("/.folio/tasks") && !isTempWorktreePath(rootPath);
}

function specialHostDirectory(projects: CatalogProject[], project: ProjectRow | null): CatalogProject | null {
  const names = new Set<string>([DEFAULT_PROJECT_NAME.toLowerCase()]);
  if (project?.name.trim()) names.add(project.name.trim().toLowerCase());
  return projects.find((item) => safeCatalogDirectory(item)
    && (defaultTasksPath(item.rootPath) || names.has(item.name.trim().toLowerCase()))) ?? null;
}

function isDraftDirectoryName(text: string): boolean {
  const value = text.trim().toLowerCase();
  if (!value) return false;
  if (value.includes("paseo-scratch")) return true;
  if (value === "scratch" || value === "tmp" || value === "temp") return true;
  return /(?:^|[-_.])(?:scratch|tmp|temp)(?:$|[-_.])/.test(value);
}

function bestSafeDirectory(
  store: FolioStore,
  connectionId: string,
  projects: CatalogProject[],
): { cwd: string; tier: number } | null {
  const occupied = new Set<string>();
  for (const row of store.tasks.listProjects()) {
    if (row.id === DEFAULT_PROJECT_ID || row.default_connection_id !== connectionId) continue;
    const cwd = row.default_cwd.trim();
    if (cwd) occupied.add(catalogRootKey(cwd).toLowerCase());
  }
  let best: { cwd: string; tier: number } | null = null;
  for (const item of projects) {
    if (!safeCatalogDirectory(item)) continue;
    const rootKey = catalogRootKey(item.rootPath).toLowerCase();
    const base = rootKey.split("/").pop() ?? "";
    const tier = isDraftDirectoryName(item.name) || isDraftDirectoryName(base)
      ? 1
      : occupied.has(rootKey) ? 3 : 2;
    if (!best || tier < best.tier) best = { cwd: item.rootPath, tier };
  }
  return best;
}