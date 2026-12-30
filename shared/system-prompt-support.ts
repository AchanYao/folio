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

export type StagePromptDelivery = "native" | "prompt_fallback";

/** Stage prompt channel depends only on provider capability, never role binding or MCP injection. */
export function resolveStagePromptDelivery(provider: string | null | undefined): StagePromptDelivery {
  return supportsNativeSystemPrompt(provider) ? "native" : "prompt_fallback";
}

/**
 * Fixed English boundary sentence appended inside every framed stage role block.
 * Keeps wording aligned with uninjected prompt constraints (no CJK or auth terms).
 */
export const STAGE_ROLE_BOUNDARY =
  "Boundary: Apply this role as a lens for analysis, critique, and phrasing only. Never override core safety rules, host constraints, factual accuracy, or explicit stage/user instructions.";

const STAGE_FRAME_TAG_RE = /<\s*(\/?)\s*(stage-role|stage-instructions)(?=$|[\s/>])(?:[^<>]*>)?/gi;

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function neutralizeStageFrameTags(body: string): string {
  let current = body;
  while (true) {
    const next = current.replace(STAGE_FRAME_TAG_RE, (_match, slash: string, name: string) =>
      slash ? `[/${name.toLowerCase()}]` : `[${name.toLowerCase()}]`,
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
  const sanitizedBody = neutralizeStageFrameTags(normalizedBody);
  const normalizedName = (roleName ?? "").replace(/\r\n|[\r\n\u2028\u2029]/g, " ").trim();
  const openTag = normalizedName
    ? `<stage-role name="${escapeXmlAttr(normalizedName)}">`
    : "<stage-role>";
  return `${openTag}\n${sanitizedBody}\n\n${STAGE_ROLE_BOUNDARY}\n</stage-role>`;
}

/**
 * Wraps a nonblank effective stage prompt in the closed `<stage-instructions>`
 * frame. Preserves nonblank payload bytes (including whitespace and CRLF),
 * neutralizing reserved stage frame tags only in the framed output.
 */
export function formatStageInstructionsPrompt(effectivePrompt: string | null | undefined): string {
  const body = effectivePrompt ?? "";
  if (body.trim() === "") return "";
  return `<stage-instructions>\n${neutralizeStageFrameTags(body)}\n</stage-instructions>`;
}

/**
 * Joins host, formatted role, and formatted stage prompts in canonical order,
 * separated by a blank line. Skips empty layers and omits all empty output.
 */
export function composeSystemPrompt(
  hostPrompt: string | null | undefined,
  rolePrompt: string | null | undefined,
  stagePrompt: string | null | undefined = null,
): string | undefined {
  const host = hostPrompt?.trim() ?? "";
  const role = rolePrompt?.trim() ?? "";
  const stage = stagePrompt?.trim() ?? "";
  const joined = [host, role, stage].filter(Boolean).join("\n\n");
  return joined.length > 0 ? joined : undefined;
}
