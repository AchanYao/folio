import type { PaseoClient, PaseoProviderControlsResult } from "@getpaseo/client";
import type { ModelCandidate, NormalizedAgent } from "@shared/dto/connection.js";
import type { CandidateFast, FastCapability } from "../domain/ports/paseo.js";
import { managedFastLabel, ownsFast, type FastKey } from "../domain/ports/paseo-fast.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";

export type FastOptions = { fast_mode?: boolean | null; service_tier?: "priority" | "default" | null };
export type FastSession = {
  candidateFastCapability?(candidate: ModelCandidate, cwd?: string): Promise<FastCapability>;
  updateAgentLabels?(agentId: string, labels: Record<string, string>): Promise<void>;
};

type ConnectionRevision = { sessionEpoch: number; sdkEpoch?: number; watchGen: number; endpointGeneration: number };

export function beforeFastSend(runtime: ConnectionRevision, generation: number, sample: () => { status: string; epoch?: number }, ownsRuntime: () => boolean, canSubmit?: () => boolean) {
  const { sessionEpoch, sdkEpoch, watchGen } = runtime;
  return () => {
    const state = sample();
    if (!ownsRuntime() || runtime.sessionEpoch !== sessionEpoch || runtime.watchGen !== watchGen
      || runtime.endpointGeneration !== generation || state.status !== "connected" || state.epoch !== sdkEpoch) {
      throw Object.assign(new Error("核对 Fast 期间 Paseo 连接已变化，派发没有发送。"), { code: "not_live" });
    }
    if (canSubmit?.() === false) throw Object.assign(new Error("核对切换设置期间当前阶段已变化，切换没有发送。"), { code: "not_live" });
  };
}

export function throwUnsentFast(error: unknown): never {
  if (commandFailureKind(error) === "rejected") throw error;
  // The read or label write may have failed after submission, but the downstream
  // create/model/continuation RPC has not been started. Label writes are idempotent.
  throw Object.assign(new Error("核对 Fast 期间无法确认连接，派发没有发送。"), { code: "not_live" });
}

export function fastCapability(result: PaseoProviderControlsResult): FastCapability {
  if (result.error || !result.controls) return "unavailable";
  if (result.controls.some((control) => control.key === "fast_mode" && control.type === "toggle")) return "fast_mode";
  if (result.controls.some((control) => control.key === "service_tier" && control.type === "select"
    && control.choices.some(({ value }) => value === "priority") && control.choices.some(({ value }) => value === "default"))) return "service_tier";
  return "unsupported";
}

export async function readFastCapability(client: PaseoClient, candidate: ModelCandidate, cwd?: string): Promise<FastCapability> {
  try {
    return fastCapability(await client.providers.listControls({
      provider: candidate.provider,
      cwd: cwd || "~",
      ...(candidate.modeId ? { modeId: candidate.modeId } : {}),
      ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
    }));
  } catch {
    // Provider responses can contain host options; only the capability leaves this boundary.
    return "unavailable";
  }
}

export async function resolveCandidateFast(session: FastSession, candidate: ModelCandidate & CandidateFast, cwd: string | undefined, assertCurrent: () => void): Promise<FastKey | undefined> {
  const capability = await session.candidateFastCapability?.(candidate, cwd) ?? "unavailable";
  assertCurrent();
  if (capability === "unsupported" || capability === "unavailable") {
    candidate.onFastUnavailable?.(capability);
    return undefined;
  }
  return capability;
}

export function fastOwnership(provider: string, key: FastKey): Record<string, string> {
  return { [managedFastLabel(provider, key)]: "1" };
}

export async function switchFastOptions(input: {
  session: FastSession; current: NormalizedAgent | null; agentId: string; target: ModelCandidate & CandidateFast;
  crossProvider: boolean; assertCurrent: () => void;
}): Promise<FastOptions | undefined> {
  const { session, current, agentId, target, crossProvider, assertCurrent } = input;
  const key = target.fast === undefined ? undefined : await resolveCandidateFast(session, target, current?.cwd, assertCurrent);
  if (key && !ownsFast(target.provider, current?.labels, key)) {
    // Register before applying: a lost apply receipt must not leave an untracked override.
    // A rejected provider switch leaves only provenance for its target provider.
    if (!session.updateAgentLabels) throw Object.assign(new Error("Paseo cannot track this Fast override."), { code: "rejected" });
    await session.updateAgentLabels(agentId, fastOwnership(target.provider, key)).catch(throwUnsentFast);
    assertCurrent();
  }
  return fastPatch(target.provider, target.fast, key, crossProvider ? undefined : current?.labels);
}

export function fastPatch(provider: string, fast: boolean | undefined, key?: FastKey, labels?: Record<string, string> | null): FastOptions | undefined {
  const toggle = key === "fast_mode" ? fast : ownsFast(provider, labels, "fast_mode") ? null : undefined;
  const tier = key === "service_tier" ? (fast ? "priority" : "default") : ownsFast(provider, labels, "service_tier") ? null : undefined;
  if (toggle === undefined && tier === undefined) return undefined;
  return { ...(toggle !== undefined ? { fast_mode: toggle } : {}), ...(tier !== undefined ? { service_tier: tier } : {}) };
}
