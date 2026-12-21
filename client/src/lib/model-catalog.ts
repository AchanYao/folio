import type { PaseoAgentProfileSummary } from "@shared/dto/connection";
import { highestThinkingOptionId, preferredModeIdFromCatalog, sortThinkingOptionsHighToLow, thinkingStrength } from "@shared/model-thinking";
import type { CatalogProject } from "@/lib/catalog-projects";

export type ModelCatalogModel = {
  id: string;
  label?: string;
  thinkingOptions?: Array<{ id: string; label: string }>;
  isDefault?: boolean;
};

export type ModelCatalogProvider = {
  id: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  error?: string | null;
  message?: string | null;
  modes: Array<{ id: string; label?: string; isUnattended?: boolean }>;
  models: ModelCatalogModel[];
};

export type ModelCatalog = {
  providers: ModelCatalogProvider[];
  profiles?: PaseoAgentProfileSummary[];
};

export type ModelCatalogPayload = ModelCatalog & {
  projects?: CatalogProject[];
  workspaces?: Array<{ id?: string; cwd: string; title?: string | null }>;
  fetchedAt?: string;
};

export type ModelCatalogSource = {
  connectionId?: string | null;
  hostName?: string | null;
  catalog?: ModelCatalog | null;
};

export type HostedModelChoice = {
  key: string;
  connectionId: string | null;
  hostName: string;
  provider: string;
  providerMeta: ModelCatalogProvider;
  model: ModelCatalogModel;
  label: string;
};

export { highestThinkingOptionId, preferredModeIdFromCatalog, sortThinkingOptionsHighToLow, thinkingStrength };

export function hostedModelLabel(hostName: string | null | undefined, provider: string): string {
  const host = hostName?.trim() ?? "";
  return host ? `${host}: ${provider}` : provider;
}

export function modelChoiceKey(connectionId: string | null | undefined, provider: string): string {
  return `${connectionId ?? ""}\u001f${provider}`;
}

export function hostedModelChoices(sources: readonly ModelCatalogSource[]): HostedModelChoice[] {
  return sources.flatMap((source) => {
    const hostName = source.hostName?.trim() || source.connectionId?.trim() || "";
    return (source.catalog?.providers ?? []).flatMap((provider) =>
      provider.models.map((model) => {
        const providerValue = `${provider.id}/${model.id}`;
        return {
          key: modelChoiceKey(source.connectionId ?? null, providerValue),
          connectionId: source.connectionId ?? null,
          hostName,
          provider: providerValue,
          providerMeta: provider,
          model,
          label: hostedModelLabel(hostName, providerValue),
        };
      }),
    );
  });
}

export function locateModelInSources(
  sources: readonly ModelCatalogSource[],
  providerValue: string,
  connectionId?: string | null,
) {
  if (connectionId) {
    const source = sources.find((item) => (item.connectionId ?? null) === connectionId) ?? null;
    if (!source) return { provider: null, model: null, source: null };
    return { ...locateModel(source.catalog ?? null, providerValue), source };
  }
  if (sources.length === 1 && sources[0]) {
    const source = sources[0];
    return { ...locateModel(source.catalog ?? null, providerValue), source };
  }
  for (const source of sources) {
    const located = locateModel(source.catalog ?? null, providerValue);
    if (located.provider || located.model) return { ...located, source };
  }
  return { provider: null, model: null, source: null };
}

export function modelSelectionDefaults(
  provider: ModelCatalogProvider | null | undefined,
  model: ModelCatalogModel | null | undefined,
) {
  return {
    modeId: preferredModeIdFromCatalog(provider),
    thinkingOptionId: highestThinkingOptionId(model?.thinkingOptions),
  };
}

export function modelChoices(catalog: ModelCatalog | null): string[] {
  if (!catalog) return [];
  return catalog.providers.flatMap((provider) => provider.models.map((model) => `${provider.id}/${model.id}`));
}

export function locateModel(catalog: ModelCatalog | null, providerValue: string) {
  const slash = providerValue.indexOf("/");
  if (!catalog || slash <= 0) return { provider: null, model: null };
  const provider = catalog.providers.find((item) => item.id === providerValue.slice(0, slash)) ?? null;
  const model = provider?.models.find((item) => item.id === providerValue.slice(slash + 1)) ?? null;
  return { provider, model };
}
