import type { DerivedMeta } from "./adapter-types.js";

export const CI_FAILURE_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "action_required",
]);

export function resolveCiScope(input: {
  repo: string;
  repoId: number | null;
  pullRequests: unknown;
  headBranch: string | null;
  hasHeadRepoField: boolean;
  headRepo: Record<string, unknown> | null;
  headSha: string | null;
  entityId: number;
}): string {
  // Step 1: Strictly 1 PR verified to belong to current base repository.
  if (Array.isArray(input.pullRequests) && input.pullRequests.length === 1) {
    const pr = asRecord(input.pullRequests[0]);
    const prNum = positiveInt(pr?.number);
    if (pr && prNum !== null) {
      const base = asRecord(pr.base);
      const baseRepo = asRecord(base?.repo);
      let belongs = false;
      if (baseRepo) {
        const baseRepoId = positiveInt(baseRepo.id);
        const baseRepoName = trimmedOrNull(baseRepo.full_name);
        if (baseRepoId !== null && input.repoId !== null && baseRepoId === input.repoId) {
          belongs = true;
        } else if (baseRepoName !== null && baseRepoName.toLowerCase() === input.repo.toLowerCase()) {
          belongs = true;
        }
      } else {
        const prUrl = trimmedOrNull(pr.url);
        const expected = `https://api.github.com/repos/${input.repo}/pulls/${prNum}`;
        if (prUrl && (prUrl === expected || prUrl.startsWith(`${expected}/`) || prUrl.startsWith(`${expected}?`))) {
          belongs = true;
        }
      }
      if (belongs) return `pr:${prNum}`;
    }
  }

  // Step 2: Head branch scoped with full fork repository identity when applicable.
  if (input.headBranch) {
    if (!input.hasHeadRepoField) return `branch:${input.headBranch}`;
    if (input.headRepo) {
      const headRepoId = positiveInt(input.headRepo.id);
      const headRepoName = trimmedOrNull(input.headRepo.full_name);
      if (headRepoId !== null || headRepoName !== null) {
        const idDiffers = headRepoId !== null && input.repoId !== null && headRepoId !== input.repoId;
        const nameDiffers = headRepoName !== null && headRepoName.toLowerCase() !== input.repo.toLowerCase();
        if (idDiffers || nameDiffers) {
          return `branch:fork:${headRepoId ?? headRepoName}:${input.headBranch}`;
        }
        const confirmedSame = (headRepoId !== null && input.repoId !== null && headRepoId === input.repoId)
          || (headRepoName !== null && headRepoName.toLowerCase() === input.repo.toLowerCase());
        if (confirmedSame) return `branch:${input.headBranch}`;
      }
    }
  }

  // Step 3: Commit SHA fallback.
  if (input.headSha) return `sha:${input.headSha}`;

  // Step 4: Entity run ID fallback.
  return `run:${input.entityId}`;
}

export function extractPrMeta(pr: Record<string, unknown>): {
  sha?: string;
  branch?: string;
  headBranch?: string;
  baseBranch?: string;
  draft?: boolean;
  merged?: boolean;
} {
  const head = asRecord(pr.head);
  const base = asRecord(pr.base);
  const headBranch = stripRefsHeads(trimmedOrNull(head?.ref)) ?? undefined;
  const baseBranch = stripRefsHeads(trimmedOrNull(base?.ref)) ?? undefined;
  const sha = trimmedOrNull(head?.sha) ?? undefined;
  const draft = typeof pr.draft === "boolean" ? pr.draft : undefined;
  const merged = typeof pr.merged === "boolean" ? pr.merged : undefined;
  return {
    ...(sha ? { sha } : {}),
    ...(headBranch ? { branch: headBranch, headBranch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(draft !== undefined ? { draft } : {}),
    ...(merged !== undefined ? { merged } : {}),
  };
}

export function buildMeta(input: {
  repo: string;
  event: string;
  action: string;
  sender: Record<string, unknown> | null;
  authorUser?: Record<string, unknown> | null;
  authorFallbackLogin?: string;
  sha?: string;
  branch?: string;
  headBranch?: string;
  baseBranch?: string;
  draft?: boolean;
  merged?: boolean;
  isPullRequest?: boolean;
  conclusion?: string;
  workflow?: string;
  workflowId?: number;
  appSlug?: string;
  appId?: number;
  severity?: string;
}): DerivedMeta {
  const meta: DerivedMeta = {
    repo: input.repo,
    event: input.event,
  };
  if (input.action) meta.action = input.action;
  const senderLogin = trimmedOrNull(input.sender?.login);
  if (senderLogin) meta.sender = senderLogin;
  if (input.sha) meta.sha = input.sha;
  if (input.branch) meta.branch = input.branch;
  if (input.headBranch) meta.headBranch = input.headBranch;
  if (input.baseBranch) meta.baseBranch = input.baseBranch;
  if (typeof input.draft === "boolean") meta.draft = input.draft;
  if (typeof input.merged === "boolean") meta.merged = input.merged;
  if (typeof input.isPullRequest === "boolean") meta.isPullRequest = input.isPullRequest;

  const authorIsBot = isBotFromUser(input.authorUser ?? null, input.authorFallbackLogin);
  const senderIsBot = isBotFromUser(input.sender);
  const isBot = senderIsBot !== undefined ? senderIsBot : authorIsBot;
  if (authorIsBot !== undefined) meta.authorIsBot = authorIsBot;
  if (senderIsBot !== undefined) meta.senderIsBot = senderIsBot;
  if (isBot !== undefined) meta.isBot = isBot;

  if (input.conclusion) meta.conclusion = input.conclusion;
  if (input.workflow) meta.workflow = input.workflow;
  if (typeof input.workflowId === "number" && Number.isFinite(input.workflowId)) meta.workflowId = input.workflowId;
  if (input.appSlug) meta.appSlug = input.appSlug;
  if (typeof input.appId === "number" && Number.isFinite(input.appId)) meta.appId = input.appId;
  if (input.severity) meta.severity = input.severity;
  return meta;
}

export function isBotFromUser(user: Record<string, unknown> | null, fallbackLogin?: string): boolean | undefined {
  const userType = trimmedOrNull(user?.type);
  const login = trimmedOrNull(user?.login);
  if (userType) {
    if (userType === "Bot") return true;
    if (login && login.endsWith("[bot]")) return true;
    return false;
  }
  if (login) return login.endsWith("[bot]");
  const fallback = trimmedOrNull(fallbackLogin);
  if (fallback) return fallback.endsWith("[bot]");
  return undefined;
}

export function stripRefsHeads(ref: string | null): string | null {
  if (!ref) return null;
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length) || null;
  return ref;
}

export function firstLine(value: string | null): string | null {
  if (!value) return null;
  const line = value.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line ? line : null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function lowerText(value: unknown, fallback: string): string {
  const text = trimmedOrNull(value);
  return text ? text.toLowerCase() : fallback;
}

export function lowerOrNull(value: string | null): string | null {
  return value ? value.toLowerCase() : null;
}

export function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) labels.push(item.trim());
    else if (item && typeof item === "object" && "name" in item && typeof item.name === "string" && item.name.trim()) {
      labels.push(item.name.trim());
    }
  }
  return labels;
}
