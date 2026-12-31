import type { NormalizedAgent } from "@shared/dto/connection.js";
import { ChatNotSent, type ChatSessionHandle, type MessageDeliveryCheck, type MessageDeliveryCheckOptions } from "../domain/ports/paseo.js";
import type { DeskConnectionState, DeskSession } from "./official.js";
import { redactAgentSnapshot } from "./observation-sync.js";

export type ChatSessionRuntimeLike = {
  session: DeskSession | null;
  connection: string;
  snapshotReady: boolean;
  watchGen: number;
  endpointGeneration: number;
  sessionEpoch: number;
  sdkEpoch?: number;
};

export type CaptureChatSessionDeps = {
  isClosed(): boolean;
  getRuntime(): ChatSessionRuntimeLike | undefined;
  endpointGenerationMatches(): boolean;
  applyConnectionState(state: DeskConnectionState): void;
  knownSecrets(): string[];
};

/**
 * Captures a single live, handshaked Paseo session fenced by instance identity,
 * sessionEpoch, watchGen, sdkEpoch, and SQLite endpoint_generation.
 */
export function captureBridgeChatSession(
  deps: CaptureChatSessionDeps,
  expectedEndpointGeneration: number,
): (ChatSessionHandle & { session: DeskSession }) | null {
  if (deps.isClosed()) return null;
  const runtime = deps.getRuntime();
  if (!runtime?.session || !deps.endpointGenerationMatches()) return null;
  if (runtime.endpointGeneration !== expectedEndpointGeneration) return null;
  const session = runtime.session;
  deps.applyConnectionState(session.getConnectionState());
  if (runtime.connection !== "connected" || !runtime.snapshotReady || runtime.session !== session) return null;
  const watchGen = runtime.watchGen;
  const sessionEpoch = runtime.sessionEpoch;
  const sdkEpoch = runtime.sdkEpoch;

  const isValid = (): boolean => {
    if (deps.isClosed()) return false;
    const current = deps.getRuntime();
    if (!current || current !== runtime || current.session !== session) return false;
    if (!deps.endpointGenerationMatches() || current.endpointGeneration !== expectedEndpointGeneration) return false;
    deps.applyConnectionState(session.getConnectionState());
    return !deps.isClosed()
      && deps.getRuntime() === runtime
      && current.session === session
      && current.connection === "connected"
      && current.snapshotReady
      && current.watchGen === watchGen
      && current.sessionEpoch === sessionEpoch
      && current.sdkEpoch === sdkEpoch
      && current.endpointGeneration === expectedEndpointGeneration
      && deps.endpointGenerationMatches();
  };

  const supportsQueue = (): boolean | null => {
    if (!isValid()) return null;
    return session.supportsNonAgentMessageQueue ? session.supportsNonAgentMessageQueue() : null;
  };

  return {
    session,
    isValid,
    supportsQueue,
    async inspectLive(agentId: string): Promise<NormalizedAgent | null> {
      if (!isValid()) throw new ChatNotSent("not_live");
      const fresh = await session.refreshAgent(agentId);
      if (!isValid()) throw new ChatNotSent("not_live");
      return fresh ? redactAgentSnapshot(fresh, deps.knownSecrets()) : null;
    },
    async sendQueued(agentId: string, text: string, messageId: string): Promise<void> {
      if (!isValid()) throw new ChatNotSent("not_live");
      if (supportsQueue() !== true) throw new ChatNotSent("queue_unsupported");
      await session.send(agentId, text, { messageId, activeTurnBehavior: "queue" });
    },
    async inspectMessageDelivery(agentId: string, options: MessageDeliveryCheckOptions): Promise<MessageDeliveryCheck> {
      if (!isValid()) return { status: "unknown" };
      if (!session.inspectMessageDelivery) return { status: "unknown" };
      return session.inspectMessageDelivery(agentId, options);
    },
  };
}
