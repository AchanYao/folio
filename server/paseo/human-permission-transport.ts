import type { PaseoClient } from "@getpaseo/client";
import type { ResolvedPermissionResponse } from "@shared/permission-proxy.js";

export type HumanPermissionResponder = (
  agentId: string,
  options: { requestId: string; response: ResolvedPermissionResponse },
) => Promise<void>;

const responders = new WeakMap<object, HumanPermissionResponder>();

/**
 * Registers the live Paseo client's human-only permission response capability
 * inside an isolated WeakMap side-channel. Neither DeskSession nor PaseoBridge
 * exposes any permission-approval method to automation or agent code paths.
 */
export function registerHumanPermissionClient(session: object, client: Pick<PaseoClient, "agents">): void {
  responders.set(session, async (agentId, options) => {
    await client.agents.ref(agentId).respondToPermission({
      requestId: options.requestId,
      response: options.response,
    });
  });
}

/** Test-only hook for FakeSession to wire an isolated human permission responder. */
export function registerHumanPermissionResponder(session: object, responder: HumanPermissionResponder): void {
  responders.set(session, responder);
}

/** Reads the isolated human-only responder bound to a fenced session instance. */
export function readHumanPermissionResponder(session: object): HumanPermissionResponder | null {
  return responders.get(session) ?? null;
}
