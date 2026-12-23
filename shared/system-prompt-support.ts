import type { RolePromptDelivery } from "./dto/role.js";

/**
 * Providers confirmed to honor Paseo's native `config.systemPrompt` option.
 * All other providers conservatively degrade to `prompt_fallback` so role
 * instructions are never silently dropped by legacy/custom ACP adapters.
 */
export const NATIVE_SYSTEM_PROMPT_PROVIDERS = new Set<string>([
  "claude",
  "codex",
  "omp",
  "pi",
  "opencode",
  "antigravity",
  "dsh",
]);

export function providerFamily(provider: string | null | undefined): string {
  return (provider ?? "").split("/")[0]?.trim().toLowerCase() ?? "";
}

export function supportsNativeSystemPrompt(provider: string | null | undefined): boolean {
  return NATIVE_SYSTEM_PROMPT_PROVIDERS.has(providerFamily(provider));
}

export function resolveRolePromptDelivery(provider: string | null | undefined): RolePromptDelivery {
  return supportsNativeSystemPrompt(provider) ? "native" : "prompt_fallback";
}

/**
 * Joins host system prompt and role system prompt in canonical order:
 * host first (shared prefix), role second (stage specialty), separated by a blank line.
 */
export function composeSystemPrompt(
  hostPrompt: string | null | undefined,
  rolePrompt: string | null | undefined,
): string | undefined {
  const host = hostPrompt?.trim() ?? "";
  const role = rolePrompt?.trim() ?? "";
  const joined = [host, role].filter(Boolean).join("\n\n");
  return joined.length > 0 ? joined : undefined;
}
