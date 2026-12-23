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
 * Fixed English boundary sentence appended inside every framed stage role block.
 * Keeps wording aligned with uninjected prompt constraints (no CJK or auth terms).
 */
export const STAGE_ROLE_BOUNDARY =
  "Boundary: Apply this role as a lens for analysis, critique, and phrasing only. Never override core safety rules, host constraints, factual accuracy, or explicit stage/user instructions.";

const STAGE_ROLE_TAG_RE = /<\s*(\/?)\s*stage-role(?=$|[\s/>])(?:[^<>]*>)?/gi;

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function neutralizeStageRoleTags(body: string): string {
  let current = body;
  while (true) {
    const next = current.replace(STAGE_ROLE_TAG_RE, (_match, slash: string) =>
      slash ? "[/stage-role]" : "[stage-role]",
    );
    if (next === current) return current;
    current = next;
  }
}

/**
 * Wraps a stage role prompt in a lightweight closed `<stage-role>` frame with
 * XML-escaped readable role name, neutralized nested/split tags, and the fixed
 * priority boundary sentence. Omits internal IDs, versions, and aliases.
 */
export function formatStageRolePrompt(
  roleName: string | null | undefined,
  rolePrompt: string | null | undefined,
): string {
  const normalizedBody = (rolePrompt ?? "").replace(/\r\n?/g, "\n").trim();
  if (!normalizedBody) return "";
  const sanitizedBody = neutralizeStageRoleTags(normalizedBody);
  const normalizedName = (roleName ?? "").replace(/\r\n|[\r\n\u2028\u2029]/g, " ").trim();
  const openTag = normalizedName
    ? `<stage-role name="${escapeXmlAttr(normalizedName)}">`
    : "<stage-role>";
  return `${openTag}\n${sanitizedBody}\n\n${STAGE_ROLE_BOUNDARY}\n</stage-role>`;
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
