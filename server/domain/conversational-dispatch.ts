import { BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT } from "@shared/conversational-dispatch-prompt.js";
import type { ModelCatalogSnapshot } from "@shared/dto/connection.js";
import type { ConversationalPromptOutcomeDto } from "@shared/dto/workspace-controls.js";
import { highestThinkingOptionId, preferredModeIdFromCatalog } from "@shared/model-thinking.js";
import { composeSystemPrompt, supportsNativeSystemPrompt } from "@shared/system-prompt-support.js";
import { readDispatchConfig } from "../dispatch-settings.js";
import { httpError } from "../errors.js";
import type { ConnectionRow } from "../store/connections.js";
import type { FolioStore } from "../store/index.js";

export type WorkspaceIntakeMode = "plain" | "conversational_dispatch";

export type ResolvedFallbackProvider = {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
};

export function parseWorkspaceIntakeMode(value: unknown): WorkspaceIntakeMode {
  if (value === undefined || value === null) return "plain";
  if (value === "plain" || value === "conversational_dispatch") return value;
  throw httpError(400, "bad_field", "field.wrong_type", { label: "intakeMode" });
}

/**
 * Rejects any client-supplied system prompt or raw agent config override on
 * `POST /api/connections/:id/workspaces`. System prompts may only be composed
 * server-side from trusted host & dispatch configuration.
 */
export function assertNoClientSystemPrompt(
  body: Record<string, unknown>,
  rawAgent?: Record<string, unknown>,
): void {
  if (Object.hasOwn(body, "systemPrompt") || Object.hasOwn(body, "appendSystemPrompt")) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "systemPrompt" });
  }
  if (!rawAgent) return;
  if (
    Object.hasOwn(rawAgent, "systemPrompt")
    || Object.hasOwn(rawAgent, "appendSystemPrompt")
    || Object.hasOwn(rawAgent, "config")
  ) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "agent.systemPrompt" });
  }
}

function isDefaultProfileName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "default" || lower === "默认";
}

function pickCatalogProvider(
  catalog: ModelCatalogSnapshot | null,
  nativeOnly: boolean,
): ResolvedFallbackProvider | null {
  if (!catalog) return null;
  const enabledProviders = (catalog.providers ?? []).filter((item) => item.enabled && item.models.length > 0);
  const enabledById = new Map(enabledProviders.map((item) => [item.id.toLowerCase(), item]));

  const profiles = (catalog.profiles ?? []).filter((profile) => {
    const providerId = profile.provider?.trim();
    if (!providerId) return false;
    if (nativeOnly && !supportsNativeSystemPrompt(providerId)) return false;
    return enabledProviders.length === 0 || enabledById.has(providerId.toLowerCase());
  });
  if (profiles.length > 0) {
    const ordered = [
      ...profiles.filter((profile) => isDefaultProfileName(profile.name)),
      ...profiles.filter((profile) => !isDefaultProfileName(profile.name)),
    ];
    const chosen = ordered[0]!;
    const catalogProvider = enabledById.get(chosen.provider.trim().toLowerCase());
    const catalogModel = chosen.model
      ? catalogProvider?.models.find((m) => m.id === chosen.model)
      : catalogProvider?.models.find((m) => m.isDefault) ?? catalogProvider?.models[0];
    const model = chosen.model?.trim() || catalogModel?.id;
    const modeId = chosen.modeId?.trim() || preferredModeIdFromCatalog(catalogProvider) || undefined;
    const thinkingOptionId = chosen.thinkingOptionId?.trim()
      || highestThinkingOptionId(catalogModel?.thinkingOptions)
      || undefined;
    return {
      provider: chosen.provider.trim(),
      ...(model ? { model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }

  const candidateProviders = nativeOnly
    ? enabledProviders.filter((item) => supportsNativeSystemPrompt(item.id))
    : enabledProviders;
  const provider = candidateProviders[0];
  if (!provider) return null;
  const model = provider.models.find((item) => item.isDefault) ?? provider.models[0];
  const modeId = preferredModeIdFromCatalog(provider) || undefined;
  const thinkingOptionId = highestThinkingOptionId(model?.thinkingOptions) || undefined;
  return {
    provider: provider.id,
    ...(model?.id ? { model: model.id } : {}),
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

/**
 * Resolves a fallback provider/model from a host's cached model catalog when the
 * workspace create request omits `agent.provider`. Prefers providers with native
 * `systemPrompt` support when requested (A7).
 */
export function resolveFallbackAgentProvider(
  catalog: ModelCatalogSnapshot | null,
  preferNativeSystemPrompt: boolean,
): ResolvedFallbackProvider | null {
  if (preferNativeSystemPrompt) {
    const native = pickCatalogProvider(catalog, true);
    if (native) return native;
  }
  return pickCatalogProvider(catalog, false);
}

/**
 * Secret-free session identity block appended for conversational dispatch sessions.
 * Contains ONLY connectionId and optional serverId (never URLs, passwords, tokens,
 * or relay keys).
 */
function buildSessionIdentityContext(connectionId: string, serverId: string | null): string {
  const lines = [
    "<folio-session-context>",
    `connectionId: ${connectionId}`,
    ...(serverId ? [`serverId: ${serverId}`] : []),
    "When calling dispatch_from_session, explicitly pass the connectionId above. Use PASEO_AGENT_ID (and PASEO_WORKSPACE_ID if set) from your environment for agentId/workspaceId.",
    "</folio-session-context>",
  ];
  return lines.join("\n");
}

export function resolveConversationalDispatchPrompt(input: {
  store: FolioStore;
  connection: Pick<ConnectionRow, "id" | "system_prompt">;
  serverId: string | null;
  intakeMode: WorkspaceIntakeMode;
  effectiveProvider: string | undefined;
}): { systemPrompt?: string; outcome?: ConversationalPromptOutcomeDto } {
  if (input.intakeMode !== "conversational_dispatch") {
    return {};
  }
  const config = readDispatchConfig(input.store);
  if (!config.enabled) {
    return { outcome: "disabled" };
  }
  if (!supportsNativeSystemPrompt(input.effectiveProvider)) {
    return { outcome: "unsupported_provider" };
  }
  const promptBody = config.conversationalPromptTemplate.trim() || BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT;
  const identityContext = buildSessionIdentityContext(input.connection.id, input.serverId);
  const systemPrompt = composeSystemPrompt(input.connection.system_prompt, promptBody, identityContext);
  return { systemPrompt, outcome: "applied" };
}
