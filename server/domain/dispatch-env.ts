import { readDispatchConfig, type DispatchConfig } from "../dispatch-settings.js";
import type { StageEnvGap } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import { BUILTIN_DISPATCH_PROMPT } from "./dispatch-prompt.js";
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
  const env = await resolveTaskEnv(store, bridge, project, {
    ...(config.connectionId ? { connectionId: config.connectionId } : {}),
    ...(config.cwd.trim() ? { cwd: config.cwd } : {}),
    ...(config.modelCandidates.length > 0 ? { modelCandidates: config.modelCandidates } : {}),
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