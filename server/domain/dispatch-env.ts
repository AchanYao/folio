import { readDispatchConfig, type DispatchConfig } from "../dispatch-settings.js";
import type { DispatchModelCandidate, ModelCandidate } from "@shared/dto/connection.js";
import type { StageEnvGap } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import { BUILTIN_DISPATCH_PROMPT } from "@shared/dispatch-prompt.js";
import type { SetupTaskPaseoPort } from "./ports/paseo.js";
import { resolveTaskEnv, type ResolvedTaskEnv } from "./task-env.js";

export type ResolvedDispatch = {
  config: DispatchConfig;
  env: ResolvedTaskEnv;
  gaps: StageEnvGap[];
};

export async function resolveDispatchEnv(store: FolioStore, bridge: SetupTaskPaseoPort): Promise<ResolvedDispatch> {
  const config = readDispatchConfig(store);
  const project = store.tasks.getDefaultProject();
  const connections = store.connections.listConnections();
  let requestedConnectionId: string | undefined = config.connectionId ?? undefined;
  let selected: DispatchModelCandidate[] = config.modelCandidates;
  if (config.connectionId) {
    selected = config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === config.connectionId);
  } else if (config.modelCandidates.some((candidate) => candidate.connectionId)) {
    const pinned = [...new Set(config.modelCandidates.flatMap((candidate) => candidate.connectionId ? [candidate.connectionId] : []))];
    const chosen = pinned.find((id) => connections.some((item) => item.id === id) && bridge.isLive(id))
      ?? pinned.find((id) => connections.some((item) => item.id === id));
    if (chosen) {
      requestedConnectionId = chosen;
      selected = config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === chosen);
    } else {
      requestedConnectionId = undefined;
      selected = config.modelCandidates.filter((candidate) => !candidate.connectionId);
    }
  }
  const explicitModels: ModelCandidate[] = selected.map((candidate) => ({
    provider: candidate.provider,
    modeId: candidate.modeId ?? null,
    thinkingOptionId: candidate.thinkingOptionId ?? null,
  }));
  const env = await resolveTaskEnv(store, bridge, project, {
    ...(requestedConnectionId ? { connectionId: requestedConnectionId } : {}),
    ...(config.cwd.trim() ? { cwd: config.cwd } : {}),
    ...(explicitModels.length > 0 ? { modelCandidates: explicitModels } : {}),
  });
  const gaps: StageEnvGap[] = [];
  if (!env.connectionId) gaps.push("connection");
  if (!env.cwd) gaps.push("cwd");
  if (env.candidates.length === 0) gaps.push("model");
  return { config, env, gaps };
}

export function dispatchPromptOf(config: DispatchConfig): string {
  return config.promptTemplate.trim() || BUILTIN_DISPATCH_PROMPT;
}