import type { ChatBinding, ChatFrame, ChatTimeline } from "@shared/dto/stage-chat.js";
import type { DriverStreamAdapter, DriverTimelineReadInput, DriverTimelineStreamInput } from "../domain/ports/execution-driver.js";
import type { PaseoBridge } from "../paseo/bridge.js";
import { nonEmptyString, projectChatPage, type TimelineHandle } from "../paseo/chat-projection.js";
import { onConnectionRetarget, streamLiveTimeline, timelinePageProblem } from "../paseo/live-timeline.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";

export type PaseoStreamAdapterDeps = { bridge: PaseoBridge; store: FolioStore };

function unavailable(reason: string): ChatTimeline {
  return { available: false, reason, entries: [] };
}

function bindingProblem(deps: PaseoStreamAdapterDeps, binding: ChatBinding): string | null {
  if (!deps.store.db.open) return "offline";
  const connection = deps.store.connections.getConnection(binding.connectionId);
  if (!connection) return "connection_missing";
  if (connection.driver_type !== "paseo") return "unsupported_driver";
  if (connection.endpoint_generation !== binding.endpointGeneration) return "endpoint_changed";
  const cached = deps.bridge.cachedAgent(binding.connectionId, binding.agentId);
  if (nonEmptyString(cached?.archivedAt) !== null) return "archived";
  return null;
}

function closedStream(binding: ChatBinding, reason: string): AsyncIterable<ChatFrame> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { ...binding, recoveryVersion: 1, type: "closed", reason } as ChatFrame;
    },
  };
}

export function paseoStreamAdapter(deps: PaseoStreamAdapterDeps): DriverStreamAdapter {
  const redact = (value: string): string => redactSensitiveText(value, deps.bridge.knownSecrets());

  const readTimeline = async (input: DriverTimelineReadInput): Promise<ChatTimeline> => {
    const initialProblem = bindingProblem(deps, input.binding);
    if (initialProblem) return unavailable(initialProblem);
    const opened = deps.bridge.openAgentTimeline(input.binding.connectionId, input.binding.agentId, input.binding.endpointGeneration);
    if (!opened.timeline || !opened.isValid()) return unavailable("offline");
    let raw;
    try {
      raw = await opened.timeline.refetch({
        direction: input.query.direction,
        ...(input.query.cursor ? { cursor: input.query.cursor } : {}),
        limit: input.query.limit,
        projection: "projected",
        wholeTurns: true,
      });
    } catch {
      const problem = bindingProblem(deps, input.binding);
      if (problem) return unavailable(problem);
      return unavailable(opened.isValid() ? "read_failed" : "offline");
    }
    const afterProblem = bindingProblem(deps, input.binding);
    if (afterProblem) return unavailable(afterProblem);
    if (!opened.isValid()) return unavailable("offline");
    const rawProblem = timelinePageProblem(raw, input.binding.agentId);
    if (rawProblem) return unavailable(rawProblem === "invalid" ? "read_failed" : rawProblem);
    return { available: true, ...input.binding, ...projectChatPage(raw, redact) };
  };

  const openTimelineStream = (input: DriverTimelineStreamInput): AsyncIterable<ChatFrame> => {
    const problem = bindingProblem(deps, input.binding);
    if (problem) return closedStream(input.binding, problem);
    const opened = deps.bridge.openAgentTimeline(input.binding.connectionId, input.binding.agentId, input.binding.endpointGeneration);
    if (!opened.timeline || !opened.isValid()) return closedStream(input.binding, "offline");
    // PaseoAgentTimelineHandle is structurally the same public timeline surface; keep one local seam.
    const timeline = opened.timeline as unknown as TimelineHandle;
    return streamLiveTimeline({
      binding: input.binding,
      timeline,
      isValid: () => bindingProblem(deps, input.binding) === null && opened.isValid(),
      invalidReason: () => bindingProblem(deps, input.binding) ?? "offline",
      isCurrentRun: input.isCurrentRun,
      signal: input.signal,
      after: input.after,
      redact,
      onConnectionSignal: (listener) => {
        const offRetarget = onConnectionRetarget(input.binding.connectionId, listener);
        const offState = deps.bridge.onWorkflowConnectionState((connectionId) => {
          if (connectionId === input.binding.connectionId) listener();
        });
        const offRun = input.onCurrentRunChanged?.(listener) ?? null;
        return () => {
          offRetarget();
          offState();
          offRun?.();
        };
      },
    });
  };

  return { readTimeline, openTimelineStream };
}
