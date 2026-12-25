import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import { catalogRootKey } from "@shared/catalog-root.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@shared/default-project.js";
import type { ModelCandidate, PaseoAgentProfileSummary } from "@shared/dto/connection.js";
import { highestThinkingOptionId, preferredModeIdFromCatalog } from "@shared/model-thinking.js";
import { readDispatchConfig } from "../dispatch-settings.js";
import type { FolioStore } from "../store/index.js";
import type { ProjectRow } from "../store/tasks.js";
import type { CatalogProject, PaseoCatalog, SetupTaskPaseoPort } from "./ports/paseo.js";
import { isTempWorktreePath } from "./ports/paseo-helpers.js";

export type ResolvedTaskEnv = {
  connectionId: string | null;
  cwd: string | null;
  candidates: ModelCandidate[];
  endpointGeneration?: number | null;
  cwdSource?: "explicit" | "auto";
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

/** Parses the project model pool defensively; malformed rows degrade to an empty pool. */
export function projectDefaultModelCandidates(
  project: Pick<ProjectRow, "default_model_candidates_json"> | null | undefined,
): ModelCandidate[] {
  const raw = project?.default_model_candidates_json;
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) continue;
    const provider = record.provider.trim();
    const slash = provider.indexOf("/");
    if (slash <= 0 || !provider.slice(0, slash).trim() || !provider.slice(slash + 1).trim()) continue;
    const candidate: ModelCandidate = {
      provider,
      modeId: typeof record.modeId === "string" && record.modeId.trim() ? record.modeId.trim() : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" && record.thinkingOptionId.trim() ? record.thinkingOptionId.trim() : null,
    };
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= 16) break;
  }
  return candidates;
}

function needsModelCatalogFetch(store: FolioStore, connectionId: string): boolean {
  const stored = store.connections.getModelCatalog(connectionId);
  const cachedModels = stored?.providers.some((provider) => provider.enabled && provider.models.length > 0) ?? false;
  return !stored || !cachedModels || stored.profiles === undefined;
}

function needsRemoteForLockedHost(
  store: FolioStore,
  project: ProjectRow | null,
  connectionId: string,
  explicitCwd: string,
  explicitModels: readonly ModelCandidate[],
): boolean {
  const projectDefaultCwd = (project?.default_cwd ?? "").trim();
  const compatibleProjectCwd = projectDefaultCwd && (!project?.default_connection_id || project.default_connection_id === connectionId)
    ? projectDefaultCwd
    : "";
  const cwd = explicitCwd.trim() || compatibleProjectCwd;
  if (!cwd) return true;
  if (explicitModels.length > 0) return false;
  return needsModelCatalogFetch(store, connectionId);
}

function needsRemoteForUnlockedHost(
  store: FolioStore,
  connections: ReadonlyArray<{ id: string }>,
  project: ProjectRow | null,
  explicitCwd: string,
  explicitModels: readonly ModelCandidate[],
): boolean {
  const fallbackId = project?.default_connection_id?.trim() || "";
  if (fallbackId && connections.some((item) => item.id === fallbackId)) {
    return needsRemoteForLockedHost(store, project, fallbackId, explicitCwd, explicitModels);
  }
  const projectDefaultCwd = (project?.default_cwd ?? "").trim();
  const compatibleProjectCwd = projectDefaultCwd && !project?.default_connection_id ? projectDefaultCwd : "";
  const cwd = explicitCwd.trim() || compatibleProjectCwd;
  if (!cwd) return true;
  if (explicitModels.length > 0) return false;
  return connections.some((item) => needsModelCatalogFetch(store, item.id));
}

/**
 * Pure local SQLite check: returns true when starting this idle unbound task
 * would invoke remote bridge.listCatalog / ensureDefaultTaskDirectory before
 * entering the startWorkflow transaction. Never performs network calls.
 */
export function needsRemoteTaskStartEnv(store: FolioStore, taskId: string): boolean {
  const task = store.tasks.getTask(taskId);
  if (!task || task.workflow_state !== "idle" || store.workflow.taskHasStages(taskId) || task.template_id) return false;
  const project = store.tasks.getProject(task.project_id);
  if (!project || project.default_template_id) return false;
  const connections = store.connections.listConnections();
  if (connections.length === 0) return false;

  if (task.project_id === DEFAULT_PROJECT_ID) {
    const config = readDispatchConfig(store);
    if (config.enabled) {
      if (config.connectionId) {
        if (!connections.some((item) => item.id === config.connectionId)) return false;
        const selected = config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === config.connectionId);
        return needsRemoteForLockedHost(store, project, config.connectionId, config.cwd, selected);
      }
      if (config.modelCandidates.some((candidate) => candidate.connectionId)) {
        const pinnedExisting = [...new Set(config.modelCandidates.flatMap((candidate) => (
          candidate.connectionId && connections.some((item) => item.id === candidate.connectionId) ? [candidate.connectionId] : []
        )))];
        if (pinnedExisting.length > 0) {
          return pinnedExisting.some((id) => needsRemoteForLockedHost(
            store,
            project,
            id,
            config.cwd,
            config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === id),
          ));
        }
        const selected = config.modelCandidates.filter((candidate) => !candidate.connectionId);
        return needsRemoteForUnlockedHost(store, connections, project, config.cwd, selected);
      }
      return needsRemoteForUnlockedHost(store, connections, project, config.cwd, config.modelCandidates);
    }
  }

  // Template-less direct-run branch (matches resolveDirectStart + resolveProjectDirectRunCandidates).
  if (projectDefaultModelCandidates(project).length > 0) return false;
  const connectionId = project.default_connection_id?.trim() || "";
  if (!connectionId || !connections.some((item) => item.id === connectionId) || !project.default_cwd.trim()) return false;
  return needsModelCatalogFetch(store, connectionId);
}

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
  explicit: { connectionId?: string; cwd?: string; modelCandidates?: ModelCandidate[]; preferredConnectionId?: string | null },
): Promise<ResolvedTaskEnv> {
  const connections = store.connections.listConnections();
  const explicitId = explicit.connectionId?.trim() || "";
  const fallbackId = project?.default_connection_id?.trim() || "";
  const fallbackExists = Boolean(fallbackId && connections.some((item) => item.id === fallbackId));
  const locked = Boolean(explicitId || fallbackExists);
  const preferredRaw = explicit.preferredConnectionId?.trim() || "";
  const preferredLiveId = !locked && preferredRaw && connections.some((item) => item.id === preferredRaw) && bridge.isLive(preferredRaw)
    ? preferredRaw
    : null;
  const provisionalId = locked
    ? (explicitId ? (connections.some((item) => item.id === explicitId) ? explicitId : null) : fallbackId)
    : (preferredLiveId ?? connections.find((item) => bridge.isLive(item.id))?.id ?? connections[0]?.id ?? null);
  const explicitModels = explicit.modelCandidates ?? [];
  const projectDefaultCwd = (project?.default_cwd ?? "").trim();
  const compatibleProjectCwd = projectDefaultCwd
    && (!project?.default_connection_id || project.default_connection_id === provisionalId)
    ? projectDefaultCwd
    : "";
  let connectionId = provisionalId;
  const initialCwd = explicit.cwd?.trim() || compatibleProjectCwd || null;
  let cwd: string | null = initialCwd;
  const cwdSource: "explicit" | "auto" = initialCwd ? "explicit" : "auto";
  let fetched: PaseoCatalog | null = null;
  let catalog: CatalogLike | null;
  let profiles: readonly PaseoAgentProfileSummary[] | undefined;

  if (locked || cwd) {
    const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
    const lockedGen = currentGeneration(store, connectionId);
    const needModels = Boolean(connectionId) && explicitModels.length === 0 && needsModelCatalogFetch(store, connectionId!);
    let projects: CatalogProject[] = [];
    let endpointGeneration: number | null = lockedGen;
    let endpointChanged = false;
    if (connectionId && bridge.isLive(connectionId) && (needModels || !cwd)) {
      const probed = await fetchHostEnvProbe(store, bridge, connectionId, explicitModels);
      endpointGeneration = probed.generation;
      if (probed.endpointChanged || !isProbeCurrent(store, connectionId, probed)) {
        endpointChanged = true;
      } else {
        fetched = probed.fetched;
        projects = probed.projects;
      }
    }
    if (endpointChanged) {
      return { connectionId, cwd: null, candidates: [], endpointGeneration, cwdSource };
    }
    const fresh = connectionId ? store.connections.getModelCatalog(connectionId) ?? stored : stored;
    catalog = fresh ?? fetched;
    profiles = fresh?.profiles ?? fetched?.profiles;
    if (!cwd) {
      cwd = await resolveSingleHostCwd(store, bridge, connectionId, project, projects, endpointGeneration);
      if (connectionId && endpointGeneration !== null && currentGeneration(store, connectionId) !== endpointGeneration) {
        return { connectionId, cwd: null, candidates: [], endpointGeneration, cwdSource };
      }
    }
    const candidates = explicitModels.length > 0 ? explicitModels : resolveAutoModelCandidates(profiles, catalog);
    return { connectionId, cwd: cwd || null, candidates, endpointGeneration, cwdSource };
  } else {
    const online = connections.filter((item) => bridge.isLive(item.id));
    if (online.length === 0) {
      connectionId = connections[0]?.id ?? null;
      const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
      catalog = stored;
      profiles = stored?.profiles;
    } else {
      const resolveHostCandidates = (id: string, fetchedItem: PaseoCatalog | null) => {
        const fresh = store.connections.getModelCatalog(id);
        const hostCatalog = fresh ?? fetchedItem;
        const hostProfiles = fresh?.profiles ?? fetchedItem?.profiles;
        return explicitModels.length > 0 ? explicitModels : resolveAutoModelCandidates(hostProfiles, hostCatalog);
      };
      let preferredFallback: ResolvedTaskEnv | null = null;
      let remaining = online;
      if (preferredLiveId) {
        const probed = await fetchHostEnvProbe(store, bridge, preferredLiveId, explicitModels);
        if (isProbeCurrent(store, preferredLiveId, probed)) {
          const preferredCwd = await resolveSingleHostCwd(store, bridge, preferredLiveId, project, probed.projects, probed.generation);
          if (isProbeCurrent(store, preferredLiveId, probed)) {
            const preferredCandidates = resolveHostCandidates(preferredLiveId, probed.fetched);
            if (preferredCwd && preferredCandidates.length > 0) {
              return { connectionId: preferredLiveId, cwd: preferredCwd, candidates: preferredCandidates, endpointGeneration: probed.generation, cwdSource: "auto" };
            }
            preferredFallback = { connectionId: preferredLiveId, cwd: preferredCwd || null, candidates: preferredCandidates, endpointGeneration: probed.generation, cwdSource: "auto" };
          }
        }
        remaining = online.filter((conn) => conn.id !== preferredLiveId);
      }
      if (remaining.length === 0 && preferredFallback) {
        return preferredFallback;
      }
      const probedHosts = new Map<string, HostEnvProbe>();
      let chosen: { id: string; cwd: string | null; probed: HostEnvProbe } | null = null;
      for (const connection of remaining) {
        const probed = await fetchHostEnvProbe(store, bridge, connection.id, explicitModels);
        probedHosts.set(connection.id, probed);
        if (!isProbeCurrent(store, connection.id, probed)) continue;
        const special = specialHostDirectory(probed.projects, project);
        if (special) {
          chosen = { id: connection.id, cwd: special.rootPath, probed };
          break;
        }
      }
      if (!chosen && typeof bridge.ensureDefaultTaskDirectory === "function") {
        for (const connection of remaining) {
          const probed = probedHosts.get(connection.id);
          if (!probed || !isProbeCurrent(store, connection.id, probed)) continue;
          let ensured: string | null;
          try {
            ensured = await bridge.ensureDefaultTaskDirectory(connection.id);
          } catch {
            ensured = null;
          }
          if (!isProbeCurrent(store, connection.id, probed)) continue;
          if (ensured && ensured.trim()) {
            chosen = { id: connection.id, cwd: ensured.trim(), probed };
            break;
          }
        }
      }
      if (!chosen) {
        let best: { id: string; cwd: string; tier: number; probed: HostEnvProbe } | null = null;
        for (const connection of remaining) {
          const probed = probedHosts.get(connection.id);
          if (!probed || !isProbeCurrent(store, connection.id, probed)) continue;
          const candidate = bestSafeDirectory(store, connection.id, probed.projects);
          if (candidate && (!best || candidate.tier < best.tier)) {
            best = { id: connection.id, cwd: candidate.cwd, tier: candidate.tier, probed };
          }
        }
        const firstCurrent = remaining.find((conn) => {
          const probed = probedHosts.get(conn.id);
          return Boolean(probed && isProbeCurrent(store, conn.id, probed));
        });
        if (best) {
          chosen = { id: best.id, cwd: best.cwd, probed: best.probed };
        } else if (firstCurrent) {
          chosen = { id: firstCurrent.id, cwd: null, probed: probedHosts.get(firstCurrent.id)! };
        } else {
          const fallbackHost = remaining[0];
          const fallbackProbe = fallbackHost ? probedHosts.get(fallbackHost.id) : undefined;
          return { connectionId: fallbackHost?.id ?? null, cwd: null, candidates: [], endpointGeneration: fallbackProbe?.generation ?? null, cwdSource: "auto" };
        }
      }
      if (!isProbeCurrent(store, chosen.id, chosen.probed)) {
        return { connectionId: chosen.id, cwd: null, candidates: [], endpointGeneration: chosen.probed.generation, cwdSource: "auto" };
      }
      connectionId = chosen.id;
      cwd = chosen.cwd;
      fetched = chosen.probed.fetched;
      const fresh = store.connections.getModelCatalog(connectionId);
      catalog = fresh ?? fetched;
      profiles = fresh?.profiles ?? fetched?.profiles;
      const otherCandidates = explicitModels.length > 0 ? explicitModels : resolveAutoModelCandidates(profiles, catalog);
      if (preferredFallback && (!cwd || otherCandidates.length === 0)) {
        const gaps = (item: ResolvedTaskEnv) => (item.cwd ? 0 : 1) + (item.candidates.length > 0 ? 0 : 1);
        const other: ResolvedTaskEnv = { connectionId, cwd: cwd || null, candidates: otherCandidates, endpointGeneration: chosen.probed.generation, cwdSource: "auto" };
        return gaps(preferredFallback) < gaps(other) ? preferredFallback : other;
      }
      return { connectionId, cwd: cwd || null, candidates: otherCandidates, endpointGeneration: chosen.probed.generation, cwdSource: "auto" };
    }
  }
  const candidates = explicitModels.length > 0 ? explicitModels : resolveAutoModelCandidates(profiles, catalog);
  return { connectionId, cwd: cwd || null, candidates };
}

type HostEnvProbe = {
  fetched: PaseoCatalog | null;
  projects: CatalogProject[];
  generation: number | null;
  endpointChanged?: boolean;
};

function currentGeneration(store: FolioStore, connectionId: string | null): number | null {
  return connectionId ? store.connections.getConnection(connectionId)?.endpoint_generation ?? null : null;
}

function isProbeCurrent(store: FolioStore, connectionId: string, probe: HostEnvProbe): boolean {
  return !probe.endpointChanged && probe.generation !== null && currentGeneration(store, connectionId) === probe.generation;
}

async function fetchHostEnvProbe(
  store: FolioStore,
  bridge: SetupTaskPaseoPort,
  connectionId: string,
  explicitModels: readonly ModelCandidate[],
): Promise<HostEnvProbe> {
  const generation = currentGeneration(store, connectionId);
  const isEndpointChanged = (error: unknown) => Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "endpoint_changed");
  const needModels = explicitModels.length === 0 && needsModelCatalogFetch(store, connectionId);
  if (!needModels && typeof bridge.listCatalogProjects === "function") {
    try {
      const projects = await bridge.listCatalogProjects(connectionId);
      if (generation !== null && currentGeneration(store, connectionId) !== generation) {
        return { fetched: null, projects: [], generation, endpointChanged: true };
      }
      return { fetched: null, projects, generation };
    } catch (error) {
      return { fetched: null, projects: [], generation, ...(isEndpointChanged(error) ? { endpointChanged: true } : {}) };
    }
  }
  try {
    const fetched = await bridge.listCatalog(connectionId);
    if (generation !== null && currentGeneration(store, connectionId) !== generation) {
      return { fetched: null, projects: [], generation, endpointChanged: true };
    }
    return { fetched, projects: fetched.projects ?? [], generation };
  } catch (error) {
    return { fetched: null, projects: [], generation, ...(isEndpointChanged(error) ? { endpointChanged: true } : {}) };
  }
}

async function resolveSingleHostCwd(
  store: FolioStore,
  bridge: SetupTaskPaseoPort,
  connectionId: string | null,
  project: ProjectRow | null,
  projects: CatalogProject[],
  expectedGeneration: number | null,
): Promise<string | null> {
  if (!connectionId) return null;
  const stillCurrent = () => expectedGeneration === null || currentGeneration(store, connectionId) === expectedGeneration;
  if (!stillCurrent()) return null;
  const special = specialHostDirectory(projects, project);
  if (special) return stillCurrent() ? special.rootPath : null;
  if (bridge.isLive(connectionId) && typeof bridge.ensureDefaultTaskDirectory === "function") {
    try {
      const ensured = await bridge.ensureDefaultTaskDirectory(connectionId);
      if (!stillCurrent()) return null;
      if (ensured && ensured.trim()) return ensured.trim();
    } catch {
      if (!stillCurrent()) return null;
      // fall through to non-Git safe directories
    }
  }
  return stillCurrent() ? bestSafeDirectory(store, connectionId, projects)?.cwd ?? null : null;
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