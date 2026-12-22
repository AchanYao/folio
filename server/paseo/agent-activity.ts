import type { AgentActivityPreviewDto } from "@shared/dto/connection.js";
import { redactSensitiveText } from "../redact.js";
import type { DeskSession } from "./official.js";

export type LiveActivitySessionHandle = {
  session: DeskSession;
  epoch: number;
  watchGen: number;
  endpointGeneration: number;
};

function isSameLiveHandle(
  before: LiveActivitySessionHandle,
  after: LiveActivitySessionHandle | null,
): boolean {
  return Boolean(
    after
    && after.session === before.session
    && after.epoch === before.epoch
    && after.watchGen === before.watchGen
    && after.endpointGeneration === before.endpointGeneration,
  );
}

/**
 * Read-only on-demand conversation excerpt for a single agent on a live host.
 * Samples and verifies live connection, healthy subscription, snapshot readiness,
 * and session/watch/endpoint identity both before and after the RPC so stale or
 * disconnecting hosts never return `freshness: "live"`.
 */
export async function readLiveAgentActivityPreview(input: {
  connectionId: string;
  agentId: string;
  limit: number;
  getLiveHandle: () => LiveActivitySessionHandle | null;
  knownSecrets: () => readonly string[];
}): Promise<AgentActivityPreviewDto> {
  const before = input.getLiveHandle();
  if (!before) {
    throw Object.assign(new Error("Host is not currently connected."), { code: "not_live" as const });
  }
  const bounded = Math.min(20, Math.max(1, Math.floor(input.limit) || 8));
  let excerpt: Awaited<ReturnType<DeskSession["readAgentTimelineExcerpt"]>>;
  try {
    excerpt = await before.session.readAgentTimelineExcerpt(input.agentId, {
      maxPages: 2,
      maxEntries: bounded,
      maxCharsPerMessage: 600,
      maxTotalChars: 4_800,
    });
  } catch (error) {
    if (!isSameLiveHandle(before, input.getLiveHandle())) {
      throw Object.assign(new Error("Host disconnected while reading agent activity."), { code: "not_live" as const });
    }
    throw error;
  }
  if (!isSameLiveHandle(before, input.getLiveHandle())) {
    throw Object.assign(new Error("Host disconnected while reading agent activity."), { code: "not_live" as const });
  }
  const secrets = input.knownSecrets();
  return {
    connectionId: input.connectionId,
    agentId: input.agentId,
    freshness: "live",
    entries: excerpt.entries.map((entry) => ({
      role: entry.role,
      text: redactSensitiveText(entry.text, secrets),
      at: entry.at,
    })),
    truncated: excerpt.truncated,
    observedAt: excerpt.agent.updatedAt ?? new Date().toISOString(),
  };
}
