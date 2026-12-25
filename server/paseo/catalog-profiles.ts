import type { PaseoClient } from "@getpaseo/client";
import type { PaseoAgentProfileSummary } from "@shared/dto/connection.js";
import type { PaseoCatalog } from "../domain/ports/paseo.js";

type ConfigApi = { config?: { get?: () => Promise<unknown> } };

/**
 * Reads only `agentProfiles` from the daemon config and immediately projects the
 * six whitelisted fields. Provider credentials, relay settings, prompts, notes,
 * options, and feature values are never read, stored, logged, or returned.
 */
export async function readAgentProfileSummaries(client: unknown): Promise<PaseoAgentProfileSummary[] | undefined> {
  const configApi = (client as ConfigApi | null | undefined)?.config;
  if (!configApi || typeof configApi.get !== "function") return undefined;
  try {
    const response = await configApi.get();
    const config = response && typeof response === "object" ? (response as { config?: unknown }).config : null;
    const profiles = config && typeof config === "object" ? (config as { agentProfiles?: unknown }).agentProfiles : null;
    if (!Array.isArray(profiles)) return [];
    const summaries: PaseoAgentProfileSummary[] = [];
    for (const value of profiles) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      if (record.enabled === false || record.disabled === true) continue;
      const id = trimmed(record.id);
      const name = trimmed(record.name);
      const provider = trimmed(record.provider);
      if (!id || !name || !provider) continue;
      summaries.push({
        id,
        name,
        provider,
        model: trimmed(record.model) || null,
        modeId: trimmed(record.modeId) || null,
        thinkingOptionId: trimmed(record.thinkingOptionId) || null,
      });
      if (summaries.length >= 64) break;
    }
    return summaries;
  } catch {
    return undefined;
  }
}

const CATALOG_PROVIDER_CONCURRENCY = 4;

/** Builds the provider catalog with thinking/mode metadata and the whitelisted profile sidecar. */
export async function buildCatalogProviders(client: PaseoClient): Promise<{
  providers: PaseoCatalog["providers"];
  profiles?: PaseoAgentProfileSummary[];
}> {
  const [available, profiles] = await Promise.all([
    client.providers.listAvailable(),
    readAgentProfileSummaries(client),
  ]);
  const items = available.providers;
  const providers = new Array<PaseoCatalog["providers"][number]>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index]!;
      const [models, modes] = await Promise.all([
        client.providers.listModels(item.provider).catch(() => null),
        client.providers.listModes(item.provider).catch(() => null),
      ]);
      providers[index] = {
        id: item.provider,
        label: item.provider,
        enabled: item.available,
        status: item.available ? "ready" : (item.error ?? "unavailable"),
        ...(item.error ? { error: item.error } : {}),
        ...("message" in item && typeof item.message === "string" ? { message: item.message } : {}),
        modes: (modes?.modes ?? []).map((mode) => ({
          id: mode.id,
          label: mode.label,
          ...(typeof mode.isUnattended === "boolean" ? { isUnattended: mode.isUnattended } : {}),
        })),
        models: (models?.models ?? []).map((model) => ({
          id: model.id,
          label: model.label,
          ...(typeof model.isDefault === "boolean" ? { isDefault: model.isDefault } : {}),
          ...(model.thinkingOptions
            ? { thinkingOptions: model.thinkingOptions.map((option) => ({ id: option.id, label: option.label })) }
            : {}),
        })),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CATALOG_PROVIDER_CONCURRENCY, items.length) }, () => worker()));
  // A successful catalog probe marks profiles as inspected even when the daemon
  // has no config API or returns no usable profiles, preventing repeated fetches.
  return { providers, profiles: profiles ?? [] };
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}