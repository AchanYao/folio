export type PermissionChoiceId = "allow" | "deny";
export type PermissionRiskLevel = "read_only" | "high";

export type PermissionContextBlockReason =
  | "demo_mode"
  | "passphrase_required"
  | "unsupported_driver"
  | "host_disabled"
  | "host_offline"
  | "snapshot_stale";

export type PermissionRequestAllowBlockReason =
  | "provider_unsupported"
  | "allow_requires_paseo"
  | "answer_requires_paseo"
  | "detail_truncated"
  | "detail_redacted";

export type PermissionRequestDenyBlockReason = "provider_unsupported";

export type PermissionMcpIdentityDto = {
  server: string;
  tool: string;
};

export type PermissionActionSummaryDto = {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
};

export type PermissionAcpOptionDto = {
  optionId: string;
  kind: string;
};

export type PermissionDetailDto =
  | { type: "shell"; command: string; cwd?: string }
  | { type: "read"; filePath: string; offset?: number; limit?: number }
  | { type: "edit"; filePath: string; unifiedDiff?: string; addedLines?: number; removedLines?: number }
  | { type: "write"; filePath: string; contentPreview?: string; lineCount?: number }
  | { type: "search"; query: string; toolName?: string }
  | { type: "fetch"; url: string; prompt?: string }
  | { type: "plan"; text: string }
  | { type: "plain_text"; label?: string; text?: string }
  | { type: "sub_agent"; subAgentType?: string; description?: string }
  | { type: "worktree_setup"; worktreePath?: string; branchName?: string }
  | { type: "unknown"; preview?: string };

export type NormalizedPendingPermission = {
  id: string;
  name: string;
  kind: string;
  title: string | null;
  description: string | null;
  provider?: string;
  mcp?: PermissionMcpIdentityDto | null;
  detail?: PermissionDetailDto | null;
  inputPreview?: string | null;
  actions?: PermissionActionSummaryDto[];
  acpOptions?: PermissionAcpOptionDto[];
  truncated?: boolean;
  patternRedacted?: boolean;
  fingerprint?: string;
};

export type ResolvedPermissionResponse =
  | { behavior: "allow"; selectedActionId?: string }
  | { behavior: "deny"; selectedActionId?: string; message?: string; interrupt?: boolean };

export type HumanPermissionTargetDto = {
  bindingKind: "stage_run" | "dispatch";
  bindingId: string;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
};

export type HumanPermissionRequestDto = {
  id: string;
  name: string;
  kind: string;
  provider: string;
  title: string | null;
  description: string | null;
  mcp?: PermissionMcpIdentityDto | null;
  detail?: PermissionDetailDto | null;
  inputPreview?: string | null;
  truncated: boolean;
  patternRedacted: boolean;
  fingerprint: string;
  risk: PermissionRiskLevel;
  holdMs: 0 | 500;
  canAllow: boolean;
  canDeny: boolean;
  allowBlockReason: PermissionRequestAllowBlockReason | null;
  denyBlockReason: PermissionRequestDenyBlockReason | null;
};

export type HumanPermissionContextDto = {
  target: HumanPermissionTargetDto | null;
  hostName: string | null;
  paseoUrl: string | null;
  canRespond: boolean;
  blockReason: PermissionContextBlockReason | null;
  requests: HumanPermissionRequestDto[];
};

export type PermissionChallengeResponseDto = {
  confirmToken: string;
  expiresAt: string;
  requestId: string;
  choiceId: PermissionChoiceId;
  fingerprint: string;
  risk: PermissionRiskLevel;
  holdMs: 0 | 500;
};

export type PermissionRespondOutcome = "resolved" | "sent_unconfirmed";

export type PermissionRespondResultDto = {
  outcome: PermissionRespondOutcome;
  requestId: string;
  choiceId: PermissionChoiceId;
};

export type PermissionChoiceResolution = {
  risk: PermissionRiskLevel;
  holdMs: 0 | 500;
  allow:
    | { ok: true; response: Extract<ResolvedPermissionResponse, { behavior: "allow" }> }
    | { ok: false; reason: PermissionRequestAllowBlockReason };
  deny:
    | { ok: true; response: Extract<ResolvedPermissionResponse, { behavior: "deny" }> }
    | { ok: false; reason: PermissionRequestDenyBlockReason };
};

export const PERMISSION_HOLD_MS = 500 as const;
export const MAX_PERMISSION_DENY_MESSAGE_LENGTH = 500;
export const MAX_NORMALIZED_PERMISSIONS = 20;
export const MAX_PERMISSION_ACTIONS = 8;

const PERSISTENT_ACTION_RE = /always|persist|session|forever|permanent|始终|永久|总是|本次会话/i;
const CODEX_SINGLE_SHOT_TOOLS = new Set(["CodexBash", "CodexFileChange"]);
const READ_ONLY_DETAIL_TYPES = new Set<PermissionDetailDto["type"]>(["read", "search"]);
const ACP_EXACT_PROVIDERS = new Set(["acp", "gemini", "copilot", "antigravity"]);
const ACP_PROVIDER_PREFIXES = ["acp-", "acp:", "acp/", "gemini-", "copilot-", "antigravity-"];

export function isPersistentActionText(value: string | null | undefined): boolean {
  return typeof value === "string" && PERSISTENT_ACTION_RE.test(value);
}

function normalizeProvider(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return "unknown";
  const slash = trimmed.indexOf("/");
  if (slash > 0 && !trimmed.startsWith("acp/")) {
    return trimmed.slice(0, slash);
  }
  return trimmed;
}

function isAcpProvider(provider: string): boolean {
  if (ACP_EXACT_PROVIDERS.has(provider)) return true;
  return ACP_PROVIDER_PREFIXES.some((prefix) => provider.startsWith(prefix));
}

function isSafeAction(action: PermissionActionSummaryDto): boolean {
  return !isPersistentActionText(action.id) && !isPersistentActionText(action.label);
}

function findExactSafeAction(
  actions: readonly PermissionActionSummaryDto[],
  id: string,
  behavior: "allow" | "deny",
): PermissionActionSummaryDto | null {
  const found = actions.find((action) => action.id === id && action.behavior === behavior);
  if (!found || !isSafeAction(found)) return null;
  return found;
}

type WhitelistMapping = {
  allow: Extract<ResolvedPermissionResponse, { behavior: "allow" }> | null;
  allowActionVariant?: PermissionActionSummaryDto["variant"];
  deny: Extract<ResolvedPermissionResponse, { behavior: "deny" }> | null;
  providerSupported: boolean;
};

function resolveProviderWhitelist(request: NormalizedPendingPermission, agentProvider?: string): WhitelistMapping {
  const provider = normalizeProvider(request.provider ?? agentProvider);
  const actions = Array.isArray(request.actions) ? request.actions : [];
  const hasActions = actions.length > 0;
  const kind = request.kind || "other";

  if (provider === "claude") {
    if (kind === "tool") {
      if (hasActions) {
        return { allow: null, deny: null, providerSupported: false };
      }
      return {
        allow: { behavior: "allow" },
        deny: { behavior: "deny" },
        providerSupported: true,
      };
    }
    return {
      allow: null,
      deny: { behavior: "deny" },
      providerSupported: true,
    };
  }

  if (provider === "codex") {
    if (kind === "tool") {
      if (request.mcp) {
        if (hasActions) {
          const allowOnce = findExactSafeAction(actions, "allow_once", "allow");
          const denyAction = findExactSafeAction(actions, "deny", "deny");
          return {
            allow: allowOnce ? { behavior: "allow", selectedActionId: "allow_once" } : null,
            allowActionVariant: allowOnce?.variant,
            deny: denyAction ? { behavior: "deny", selectedActionId: "deny" } : null,
            providerSupported: Boolean(allowOnce || denyAction),
          };
        }
        return {
          allow: { behavior: "allow" },
          deny: { behavior: "deny" },
          providerSupported: true,
        };
      }
      if (CODEX_SINGLE_SHOT_TOOLS.has(request.name) && !hasActions) {
        return {
          allow: { behavior: "allow" },
          deny: { behavior: "deny" },
          providerSupported: true,
        };
      }
      return { allow: null, deny: null, providerSupported: false };
    }
    if (hasActions) {
      const denyAction = findExactSafeAction(actions, "deny", "deny");
      return {
        allow: null,
        deny: denyAction ? { behavior: "deny", selectedActionId: "deny" } : null,
        providerSupported: Boolean(denyAction),
      };
    }
    return {
      allow: null,
      deny: { behavior: "deny" },
      providerSupported: true,
    };
  }

  if (provider === "opencode") {
    const allowAction = hasActions ? findExactSafeAction(actions, "once", "allow") : undefined;
    const denyAction = hasActions ? findExactSafeAction(actions, "reject", "deny") : undefined;
    if (kind === "tool") {
      const allow = !hasActions || allowAction ? { behavior: "allow" as const, selectedActionId: "once" } : null;
      const deny = !hasActions || denyAction ? { behavior: "deny" as const, selectedActionId: "reject" } : null;
      return {
        allow,
        allowActionVariant: allowAction?.variant,
        deny,
        providerSupported: Boolean(allow || deny),
      };
    }
    const deny = !hasActions || denyAction ? { behavior: "deny" as const, selectedActionId: "reject" } : null;
    return {
      allow: null,
      deny,
      providerSupported: Boolean(deny),
    };
  }

  if (isAcpProvider(provider)) {
    const options = Array.isArray(request.acpOptions) ? request.acpOptions : [];
    if (options.length === 0) {
      return { allow: null, deny: null, providerSupported: false };
    }
    const matchingAction = (optionId: string) => actions.find((action) => action.id === optionId);
    const isSafeOption = (option: PermissionAcpOptionDto) => {
      if (!option.optionId || isPersistentActionText(option.optionId)) return false;
      const action = matchingAction(option.optionId);
      if (action && isPersistentActionText(action.label)) return false;
      return true;
    };
    const allowOnce = options.filter((option) => option.kind === "allow_once" && isSafeOption(option));
    const rejectOnce = options.filter((option) => option.kind === "reject_once" && isSafeOption(option));
    const allowOption = kind === "tool" && allowOnce.length === 1 ? allowOnce[0]! : null;
    const rejectOption = rejectOnce.length === 1 ? rejectOnce[0]! : null;
    return {
      allow: allowOption ? { behavior: "allow", selectedActionId: allowOption.optionId } : null,
      allowActionVariant: allowOption ? matchingAction(allowOption.optionId)?.variant : undefined,
      deny: rejectOption ? { behavior: "deny", selectedActionId: rejectOption.optionId } : null,
      providerSupported: Boolean(allowOption || rejectOption),
    };
  }

  return { allow: null, deny: null, providerSupported: false };
}

export function resolvePermissionChoices(
  request: NormalizedPendingPermission,
  agentProvider?: string,
): PermissionChoiceResolution {
  const kind = request.kind || "other";
  const mapped = resolveProviderWhitelist(request, agentProvider);
  const isReadOnlyTool = kind === "tool"
    && !request.mcp
    && request.detail != null
    && READ_ONLY_DETAIL_TYPES.has(request.detail.type)
    && mapped.allowActionVariant !== "danger";
  const risk: PermissionRiskLevel = isReadOnlyTool ? "read_only" : "high";
  const holdMs: 0 | 500 = risk === "read_only" ? 0 : PERMISSION_HOLD_MS;

  const deny: PermissionChoiceResolution["deny"] = mapped.deny
    ? { ok: true, response: mapped.deny }
    : { ok: false, reason: "provider_unsupported" };

  if (kind === "question") {
    return {
      risk: "high",
      holdMs: PERMISSION_HOLD_MS,
      allow: { ok: false, reason: mapped.providerSupported ? "answer_requires_paseo" : "provider_unsupported" },
      deny,
    };
  }
  if (kind !== "tool") {
    return {
      risk: "high",
      holdMs: PERMISSION_HOLD_MS,
      allow: { ok: false, reason: mapped.providerSupported ? "allow_requires_paseo" : "provider_unsupported" },
      deny,
    };
  }
  if (!mapped.allow) {
    return {
      risk,
      holdMs,
      allow: { ok: false, reason: "provider_unsupported" },
      deny,
    };
  }
  if (risk === "high") {
    if (request.truncated) {
      return { risk, holdMs, allow: { ok: false, reason: "detail_truncated" }, deny };
    }
    if (request.patternRedacted) {
      return { risk, holdMs, allow: { ok: false, reason: "detail_redacted" }, deny };
    }
  }
  return {
    risk,
    holdMs,
    allow: { ok: true, response: mapped.allow },
    deny,
  };
}

export function projectHumanPermissionRequest(
  request: NormalizedPendingPermission,
  agentProvider?: string,
): HumanPermissionRequestDto {
  const resolved = resolvePermissionChoices(request, agentProvider);
  const provider = request.provider ?? agentProvider ?? "unknown";
  return {
    id: request.id,
    name: request.name,
    kind: request.kind,
    provider,
    title: request.title,
    description: request.description,
    ...(request.mcp ? { mcp: request.mcp } : {}),
    ...(request.detail ? { detail: request.detail } : {}),
    ...(request.inputPreview ? { inputPreview: request.inputPreview } : {}),
    truncated: Boolean(request.truncated),
    patternRedacted: Boolean(request.patternRedacted),
    fingerprint: request.fingerprint ?? "",
    risk: resolved.risk,
    holdMs: resolved.holdMs,
    canAllow: resolved.allow.ok,
    canDeny: resolved.deny.ok,
    allowBlockReason: resolved.allow.ok ? null : resolved.allow.reason,
    denyBlockReason: resolved.deny.ok ? null : resolved.deny.reason,
  };
}
