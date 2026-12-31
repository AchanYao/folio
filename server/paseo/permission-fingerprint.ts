import { createHmac, randomBytes } from "node:crypto";
import {
  MAX_NORMALIZED_PERMISSIONS,
  MAX_PERMISSION_ACTIONS,
  type NormalizedPendingPermission,
  type PermissionAcpOptionDto,
  type PermissionActionSummaryDto,
  type PermissionDetailDto,
  type PermissionMcpIdentityDto,
} from "@shared/permission-proxy.js";
import { redactSensitiveText } from "../redact.js";

// Process-local HMAC key; never persisted to disk. Restarts invalidate prior fingerprints as intended.
const PERMISSION_FINGERPRINT_KEY = randomBytes(32);

export type RawPermissionRecord = {
  id?: string;
  provider?: string;
  name?: string;
  kind?: string;
  title?: string;
  description?: string;
  mcp?: unknown;
  detail?: unknown;
  input?: unknown;
  actions?: unknown;
  suggestions?: unknown;
  metadata?: unknown;
};

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined && typeof item !== "function" && typeof item !== "symbol")
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

export function computePermissionFingerprint(raw: unknown): string {
  return createHmac("sha256", PERMISSION_FINGERPRINT_KEY).update(canonicalJson(raw)).digest("hex");
}

function clip(value: string, max: number, state: { truncated: boolean }): string {
  if (value.length <= max) return value;
  state.truncated = true;
  return `${value.slice(0, max)}…`;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function countLines(value: string): number {
  if (!value) return 0;
  return value.split(/\r?\n/).length;
}

function synthesizeEditDiff(oldText: string | null, newText: string | null): { diff: string; added: number; removed: number } | null {
  if (oldText === null && newText === null) return null;
  const oldLines = oldText ? oldText.split(/\r?\n/) : [];
  const newLines = newText ? newText.split(/\r?\n/) : [];
  const lines = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return { diff: lines.join("\n"), added: newLines.length, removed: oldLines.length };
}

function countUnifiedDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

function safeJsonPreview(value: unknown, max: number, state: { truncated: boolean }): string | null {
  if (value === undefined || value === null) return null;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (!serialized) return null;
    return clip(serialized, max, state);
  } catch {
    state.truncated = true;
    return "[unserializable]";
  }
}

function extractMcp(raw: unknown, state: { truncated: boolean }): PermissionMcpIdentityDto | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const server = readString(record.server)?.trim();
  const tool = readString(record.tool)?.trim();
  if (!server || !tool) return null;
  return {
    server: clip(server, 120, state),
    tool: clip(tool, 120, state),
  };
}

function extractDetail(raw: unknown, state: { truncated: boolean }): PermissionDetailDto | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const type = readString(record.type);
  if (!type) return null;
  switch (type) {
    case "shell": {
      const command = readString(record.command) ?? "";
      const cwd = readString(record.cwd);
      return {
        type: "shell",
        command: clip(command, 2000, state),
        ...(cwd ? { cwd: clip(cwd, 400, state) } : {}),
      };
    }
    case "read": {
      const filePath = readString(record.filePath) ?? "";
      const offset = readFiniteNumber(record.offset);
      const limit = readFiniteNumber(record.limit);
      return {
        type: "read",
        filePath: clip(filePath, 500, state),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }
    case "edit": {
      const filePath = readString(record.filePath) ?? "";
      const unifiedDiff = readString(record.unifiedDiff);
      const oldString = readString(record.oldString);
      const newString = readString(record.newString);
      let preview: string | undefined;
      let addedLines: number | undefined;
      let removedLines: number | undefined;
      if (unifiedDiff !== null) {
        const counts = countUnifiedDiffLines(unifiedDiff);
        addedLines = counts.added;
        removedLines = counts.removed;
        preview = clip(unifiedDiff, 3000, state);
      } else {
        const synthesized = synthesizeEditDiff(oldString, newString);
        if (synthesized) {
          addedLines = synthesized.added;
          removedLines = synthesized.removed;
          preview = clip(synthesized.diff, 3000, state);
        }
      }
      return {
        type: "edit",
        filePath: clip(filePath, 500, state),
        ...(preview !== undefined ? { unifiedDiff: preview } : {}),
        ...(addedLines !== undefined ? { addedLines } : {}),
        ...(removedLines !== undefined ? { removedLines } : {}),
      };
    }
    case "write": {
      const filePath = readString(record.filePath) ?? "";
      const content = readString(record.content);
      return {
        type: "write",
        filePath: clip(filePath, 500, state),
        ...(content !== null ? { contentPreview: clip(content, 2000, state), lineCount: countLines(content) } : {}),
      };
    }
    case "search": {
      const query = readString(record.query) ?? "";
      const toolName = readString(record.toolName);
      return {
        type: "search",
        query: clip(query, 500, state),
        ...(toolName ? { toolName: clip(toolName, 60, state) } : {}),
      };
    }
    case "fetch": {
      const url = readString(record.url) ?? "";
      const prompt = readString(record.prompt);
      return {
        type: "fetch",
        url: clip(url, 1000, state),
        ...(prompt ? { prompt: clip(prompt, 500, state) } : {}),
      };
    }
    case "plan": {
      const text = readString(record.text) ?? "";
      return { type: "plan", text: clip(text, 2000, state) };
    }
    case "plain_text": {
      const label = readString(record.label);
      const text = readString(record.text);
      return {
        type: "plain_text",
        ...(label ? { label: clip(label, 200, state) } : {}),
        ...(text ? { text: clip(text, 2000, state) } : {}),
      };
    }
    case "sub_agent": {
      const subAgentType = readString(record.subAgentType);
      const description = readString(record.description);
      return {
        type: "sub_agent",
        ...(subAgentType ? { subAgentType: clip(subAgentType, 120, state) } : {}),
        ...(description ? { description: clip(description, 1000, state) } : {}),
      };
    }
    case "worktree_setup": {
      const worktreePath = readString(record.worktreePath);
      const branchName = readString(record.branchName);
      return {
        type: "worktree_setup",
        ...(worktreePath ? { worktreePath: clip(worktreePath, 500, state) } : {}),
        ...(branchName ? { branchName: clip(branchName, 200, state) } : {}),
      };
    }
    case "unknown": {
      const preview = safeJsonPreview(record.input, 1500, state);
      return {
        type: "unknown",
        ...(preview ? { preview } : {}),
      };
    }
    default:
      return null;
  }
}

function extractActions(raw: unknown, state: { truncated: boolean }): PermissionActionSummaryDto[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  if (raw.length > MAX_PERMISSION_ACTIONS) state.truncated = true;
  const result: PermissionActionSummaryDto[] = [];
  for (const item of raw.slice(0, MAX_PERMISSION_ACTIONS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = readString(rec.id)?.trim();
    const label = readString(rec.label)?.trim();
    const behavior = rec.behavior === "allow" || rec.behavior === "deny" ? rec.behavior : null;
    if (!id || !label || !behavior) continue;
    const variant = rec.variant === "primary" || rec.variant === "secondary" || rec.variant === "danger"
      ? rec.variant
      : undefined;
    const intent = rec.intent === "implement" || rec.intent === "implement_resume" || rec.intent === "dismiss"
      ? rec.intent
      : undefined;
    result.push({
      id: clip(id, 120, state),
      label: clip(label, 200, state),
      behavior,
      ...(variant ? { variant } : {}),
      ...(intent ? { intent } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function extractAcpOptions(metadata: unknown): PermissionAcpOptionDto[] | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const options = (metadata as Record<string, unknown>).options;
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const result: PermissionAcpOptionDto[] = [];
  for (const item of options.slice(0, 16)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const optionId = readString(rec.optionId)?.trim();
    const kind = readString(rec.kind)?.trim();
    if (!optionId || !kind) continue;
    result.push({
      optionId: optionId.slice(0, 120),
      kind: kind.slice(0, 60),
    });
  }
  return result.length > 0 ? result : undefined;
}

function hasPatternRedaction(value: string | null | undefined): boolean {
  if (!value) return false;
  return redactSensitiveText(value, []) !== value;
}

export function permissionHasPatternRedaction(item: NormalizedPendingPermission): boolean {
  if (hasPatternRedaction(item.title) || hasPatternRedaction(item.description) || hasPatternRedaction(item.inputPreview)) {
    return true;
  }
  if (item.mcp && (hasPatternRedaction(item.mcp.server) || hasPatternRedaction(item.mcp.tool))) {
    return true;
  }
  if (item.detail) {
    const d = item.detail;
    switch (d.type) {
      case "shell":
        return hasPatternRedaction(d.command) || hasPatternRedaction(d.cwd);
      case "read":
        return hasPatternRedaction(d.filePath);
      case "edit":
        return hasPatternRedaction(d.filePath) || hasPatternRedaction(d.unifiedDiff);
      case "write":
        return hasPatternRedaction(d.filePath) || hasPatternRedaction(d.contentPreview);
      case "search":
        return hasPatternRedaction(d.query);
      case "fetch":
        return hasPatternRedaction(d.url) || hasPatternRedaction(d.prompt);
      case "plan":
        return hasPatternRedaction(d.text);
      case "plain_text":
        return hasPatternRedaction(d.label) || hasPatternRedaction(d.text);
      case "sub_agent":
        return hasPatternRedaction(d.subAgentType) || hasPatternRedaction(d.description);
      case "worktree_setup":
        return hasPatternRedaction(d.worktreePath) || hasPatternRedaction(d.branchName);
      case "unknown":
        return hasPatternRedaction(d.preview);
    }
  }
  return false;
}

export function normalizePendingPermissions(
  permissions: readonly RawPermissionRecord[],
  agentProvider: string,
): NormalizedPendingPermission[] {
  const result: NormalizedPendingPermission[] = [];
  for (const item of permissions.slice(0, MAX_NORMALIZED_PERMISSIONS)) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    const fingerprint = computePermissionFingerprint(item);
    const state = { truncated: false };
    const provider = readString(item.provider)?.trim() || agentProvider || "unknown";
    const name = clip(readString(item.name) ?? "permission", 200, state);
    const kind = readString(item.kind) ?? "other";
    const title = item.title != null ? clip(String(item.title), 300, state) : null;
    const description = item.description != null ? clip(String(item.description), 2000, state) : null;
    const mcp = extractMcp(item.mcp, state);
    const detail = extractDetail(item.detail, state);
    const inputPreview = (!detail || detail.type === "unknown") && item.input !== undefined
      ? safeJsonPreview(item.input, 1500, state)
      : null;
    const actions = extractActions(item.actions, state);
    const acpOptions = extractAcpOptions(item.metadata);
    const normalized: NormalizedPendingPermission = {
      id: item.id,
      name,
      kind,
      title,
      description,
      provider,
      ...(mcp ? { mcp } : {}),
      ...(detail ? { detail } : {}),
      ...(inputPreview ? { inputPreview } : {}),
      ...(actions ? { actions } : {}),
      ...(acpOptions ? { acpOptions } : {}),
      ...(state.truncated ? { truncated: true } : {}),
      fingerprint,
    };
    if (permissionHasPatternRedaction(normalized)) {
      normalized.patternRedacted = true;
    }
    result.push(normalized);
  }
  return result;
}

function redactDetail(detail: PermissionDetailDto, known: readonly string[]): PermissionDetailDto {
  const r = (value: string) => redactSensitiveText(value, known);
  const opt = (value: string | undefined) => (value === undefined ? undefined : redactSensitiveText(value, known));
  switch (detail.type) {
    case "shell":
      return { type: "shell", command: r(detail.command), ...(detail.cwd !== undefined ? { cwd: opt(detail.cwd) } : {}) };
    case "read":
      return { ...detail, filePath: r(detail.filePath) };
    case "edit":
      return {
        ...detail,
        filePath: r(detail.filePath),
        ...(detail.unifiedDiff !== undefined ? { unifiedDiff: opt(detail.unifiedDiff) } : {}),
      };
    case "write":
      return {
        ...detail,
        filePath: r(detail.filePath),
        ...(detail.contentPreview !== undefined ? { contentPreview: opt(detail.contentPreview) } : {}),
      };
    case "search":
      return { ...detail, query: r(detail.query) };
    case "fetch":
      return {
        type: "fetch",
        url: r(detail.url),
        ...(detail.prompt !== undefined ? { prompt: opt(detail.prompt) } : {}),
      };
    case "plan":
      return { type: "plan", text: r(detail.text) };
    case "plain_text":
      return {
        type: "plain_text",
        ...(detail.label !== undefined ? { label: opt(detail.label) } : {}),
        ...(detail.text !== undefined ? { text: opt(detail.text) } : {}),
      };
    case "sub_agent":
      return {
        type: "sub_agent",
        ...(detail.subAgentType !== undefined ? { subAgentType: opt(detail.subAgentType) } : {}),
        ...(detail.description !== undefined ? { description: opt(detail.description) } : {}),
      };
    case "worktree_setup":
      return {
        type: "worktree_setup",
        ...(detail.worktreePath !== undefined ? { worktreePath: opt(detail.worktreePath) } : {}),
        ...(detail.branchName !== undefined ? { branchName: opt(detail.branchName) } : {}),
      };
    case "unknown":
      return {
        type: "unknown",
        ...(detail.preview !== undefined ? { preview: opt(detail.preview) } : {}),
      };
  }
}

export function redactPendingPermission(
  item: NormalizedPendingPermission,
  known: readonly string[],
): NormalizedPendingPermission {
  const fingerprint = item.fingerprint ?? computePermissionFingerprint(item);
  const patternRedacted = item.patternRedacted === true || permissionHasPatternRedaction(item);
  const clean = (value: string | null): string | null => (value == null ? value : redactSensitiveText(value, known));
  return {
    ...item,
    name: redactSensitiveText(item.name, known),
    title: clean(item.title),
    description: clean(item.description),
    ...(item.mcp
      ? {
          mcp: {
            server: redactSensitiveText(item.mcp.server, known),
            tool: redactSensitiveText(item.mcp.tool, known),
          },
        }
      : {}),
    ...(item.detail ? { detail: redactDetail(item.detail, known) } : {}),
    ...(item.inputPreview !== undefined ? { inputPreview: clean(item.inputPreview) } : {}),
    ...(item.actions
      ? {
          actions: item.actions.map((action) => ({
            ...action,
            label: redactSensitiveText(action.label, known),
          })),
        }
      : {}),
    ...(patternRedacted ? { patternRedacted: true } : {}),
    fingerprint,
  };
}
