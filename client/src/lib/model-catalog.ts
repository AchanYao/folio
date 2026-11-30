type Model = { id: string; label?: string; thinkingOptions?: Array<{ id: string; label: string }> };
type Provider = { id: string; modes: Array<{ id: string; label: string }>; models: Model[] };

export type ModelCatalog = { providers: Provider[] };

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
