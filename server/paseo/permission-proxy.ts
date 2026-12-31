import { createHash, randomBytes } from "node:crypto";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import {
  MAX_PERMISSION_DENY_MESSAGE_LENGTH,
  resolvePermissionChoices,
  type HumanPermissionTargetDto,
  type NormalizedPendingPermission,
  type PermissionChallengeResponseDto,
  type PermissionChoiceId,
  type PermissionRespondOutcome,
  type PermissionRespondResultDto,
  type ResolvedPermissionResponse,
} from "@shared/permission-proxy.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { ownerHashKey } from "../site-passphrase.js";
import type { FolioStore } from "../store/index.js";
import type { ConnectionRow } from "../store/connections.js";
import type { PaseoBridge } from "./bridge.js";
import { readHumanPermissionResponder } from "./human-permission-transport.js";
import { canonicalJson } from "./permission-fingerprint.js";

const CHALLENGE_TTL_MS = 60_000;
const MAX_CHALLENGES = 256;
const TOMBSTONE_TTL_MS = 60_000;
const MAX_TOMBSTONES = 512;
const DEFAULT_VERIFY_DELAYS_MS = [150, 600] as const;

const OPEN_STAGE_RUN_STATUSES = new Set(["starting", "running", "awaiting_delivery", "waiting_human"]);
const CHALLENGE_ALLOWED_KEYS = new Set(["target", "choiceId", "expectedFingerprint", "message", "interrupt"]);
const RESPOND_ALLOWED_KEYS = new Set(["confirmToken", "target", "choiceId", "message", "interrupt"]);
const TARGET_ALLOWED_KEYS = new Set(["bindingKind", "bindingId", "connectionId", "endpointGeneration", "agentId"]);

type StoredChallenge = {
  sessionId: string;
  taskId: string;
  target: HumanPermissionTargetDto;
  requestId: string;
  requestFingerprint: string;
  choiceId: PermissionChoiceId;
  message: string | undefined;
  interrupt: boolean | undefined;
  decisionDigest: string;
  expiresAtMs: number;
};

export type PermissionProxyOptions = {
  store: FolioStore;
  bridge: PaseoBridge;
  demo: boolean;
  now?: () => number;
  verifyDelaysMs?: readonly number[];
  onDispatchResolved?: (input: {
    taskId: string;
    dispatchId: string;
    connectionId: string;
    agentId: string;
    observedAgent: NormalizedAgent | null;
  }) => void;
};

export function hasRealSitePassphrase(store: FolioStore, demo: boolean): boolean {
  return !demo && Boolean(store.settings.getSetting(ownerHashKey));
}

export function assertRealSitePassphrase(store: FolioStore, demo: boolean): void {
  if (!hasRealSitePassphrase(store, demo)) {
    throw httpError(403, "permission_proxy_passphrase_required", "permission.passphrase_required");
  }
}

function requestKey(connectionId: string, endpointGeneration: number, agentId: string, requestId: string): string {
  return `${connectionId}\x00${endpointGeneration}\x00${agentId}\x00${requestId}`;
}

function digestDecision(choiceId: PermissionChoiceId, response: ResolvedPermissionResponse): string {
  return createHash("sha256").update(canonicalJson({ choiceId, response })).digest("hex");
}

function rejectUnknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw httpError(400, "bad_field", "permission.unsupported_field", { label: key });
    }
  }
}

function parseChoiceId(value: unknown): PermissionChoiceId {
  if (value === "allow" || value === "deny") return value;
  throw httpError(400, "bad_field", "field.wrong_type", { label: "choiceId" });
}

function parseDenyOptions(
  choiceId: PermissionChoiceId,
  body: Record<string, unknown>,
): { message: string | undefined; interrupt: boolean | undefined } {
  if (choiceId === "allow") {
    if (body.message !== undefined || body.interrupt !== undefined) {
      throw httpError(400, "bad_field", "permission.unsupported_field", { label: body.message !== undefined ? "message" : "interrupt" });
    }
    return { message: undefined, interrupt: undefined };
  }
  let message: string | undefined;
  if (body.message !== undefined) {
    if (typeof body.message !== "string") {
      throw httpError(400, "bad_field", "field.must_be_text", { label: "message" });
    }
    const trimmed = body.message.trim();
    if (trimmed.length > MAX_PERMISSION_DENY_MESSAGE_LENGTH) {
      throw httpError(400, "bad_field", "field.too_long", {
        label: "message",
        actual: trimmed.length,
        max: MAX_PERMISSION_DENY_MESSAGE_LENGTH,
      });
    }
    message = trimmed.length > 0 ? trimmed : undefined;
  }
  let interrupt: boolean | undefined;
  if (body.interrupt !== undefined) {
    if (typeof body.interrupt !== "boolean") {
      throw httpError(400, "bad_field", "field.must_be_boolean", { label: "interrupt" });
    }
    interrupt = body.interrupt;
  }
  return { message, interrupt };
}

function parseNonEmptyString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label });
  const trimmed = value.trim();
  if (!trimmed) throw httpError(400, "bad_field", "field.required", { label });
  if (trimmed.length > max) throw httpError(400, "bad_field", "field.too_long", { label, actual: trimmed.length, max });
  return trimmed;
}

function parseTarget(raw: unknown): HumanPermissionTargetDto {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "bad_field", "field.required", { label: "target" });
  }
  const obj = raw as Record<string, unknown>;
  rejectUnknownKeys(obj, TARGET_ALLOWED_KEYS);
  const bindingKind = obj.bindingKind === "stage_run" || obj.bindingKind === "dispatch" ? obj.bindingKind : null;
  if (!bindingKind) throw httpError(400, "bad_field", "field.wrong_type", { label: "target.bindingKind" });
  const bindingId = parseNonEmptyString(obj.bindingId, "target.bindingId", 120);
  const connectionId = parseNonEmptyString(obj.connectionId, "target.connectionId", 120);
  const agentId = parseNonEmptyString(obj.agentId, "target.agentId", 200);
  if (typeof obj.endpointGeneration !== "number" || !Number.isInteger(obj.endpointGeneration) || obj.endpointGeneration < 0) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "target.endpointGeneration" });
  }
  return {
    bindingKind,
    bindingId,
    connectionId,
    endpointGeneration: obj.endpointGeneration,
    agentId,
  };
}

function targetsEqual(a: HumanPermissionTargetDto, b: HumanPermissionTargetDto): boolean {
  return a.bindingKind === b.bindingKind
    && a.bindingId === b.bindingId
    && a.connectionId === b.connectionId
    && a.endpointGeneration === b.endpointGeneration
    && a.agentId === b.agentId;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class HumanPermissionProxy {
  private readonly challenges = new Map<string, StoredChallenge>();
  private readonly inFlight = new Set<string>();
  private readonly sentTombstones = new Map<string, number>();
  private readonly now: () => number;
  private readonly verifyDelaysMs: readonly number[];

  constructor(private readonly opts: PermissionProxyOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.verifyDelaysMs = opts.verifyDelaysMs ?? DEFAULT_VERIFY_DELAYS_MS;
  }

  invalidateSession(sessionId: string): void {
    for (const [token, entry] of this.challenges) {
      if (entry.sessionId === sessionId) this.challenges.delete(token);
    }
  }

  invalidateConnection(connectionId: string): void {
    for (const [token, entry] of this.challenges) {
      if (entry.target.connectionId === connectionId) this.challenges.delete(token);
    }
    const prefix = `${connectionId}\x00`;
    for (const key of this.sentTombstones.keys()) {
      if (key.startsWith(prefix)) this.sentTombstones.delete(key);
    }
  }

  async createChallenge(input: {
    sessionId: string;
    taskId: string;
    requestId: string;
    body: Record<string, unknown>;
  }): Promise<PermissionChallengeResponseDto> {
    assertRealSitePassphrase(this.opts.store, this.opts.demo);
    rejectUnknownKeys(input.body, CHALLENGE_ALLOWED_KEYS);
    const target = parseTarget(input.body.target);
    const choiceId = parseChoiceId(input.body.choiceId);
    const expectedFingerprint = parseNonEmptyString(input.body.expectedFingerprint, "expectedFingerprint", 128);
    const { message, interrupt } = parseDenyOptions(choiceId, input.body);

    this.validateTaskBindingAndHost(input.taskId, target);
    const key = requestKey(target.connectionId, target.endpointGeneration, target.agentId, input.requestId);
    this.assertNotInFlightOrTombstoned(key);

    const lease = this.captureFencedLease(target.connectionId, target.endpointGeneration);
    const liveAgent = await this.inspectLiveFenced(lease, target.agentId);
    const req = liveAgent?.pendingPermissions.find((item) => item.id === input.requestId);
    if (!req) {
      await this.bestEffortRefresh(target.connectionId, target.agentId);
      throw httpError(409, "permission_already_resolved", "permission.already_resolved");
    }
    const liveFingerprint = req.fingerprint ?? "";
    if (!liveFingerprint || liveFingerprint !== expectedFingerprint) {
      await this.bestEffortRefresh(target.connectionId, target.agentId);
      throw httpError(409, "permission_request_changed", "permission.request_changed");
    }

    const { resolvedResponse, risk, holdMs } = this.resolveAllowedResponse(req, liveAgent!.provider, choiceId, message, interrupt);
    const nowMs = this.now();
    this.pruneChallenges(nowMs);
    const confirmToken = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
    this.challenges.set(confirmToken, {
      sessionId: input.sessionId,
      taskId: input.taskId,
      target,
      requestId: input.requestId,
      requestFingerprint: liveFingerprint,
      choiceId,
      message,
      interrupt,
      decisionDigest: digestDecision(choiceId, resolvedResponse),
      expiresAtMs,
    });
    return {
      confirmToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
      requestId: input.requestId,
      choiceId,
      fingerprint: liveFingerprint,
      risk,
      holdMs,
    };
  }

  async respond(input: {
    sessionId: string;
    actorName: string;
    taskId: string;
    requestId: string;
    body: Record<string, unknown>;
  }): Promise<PermissionRespondResultDto> {
    assertRealSitePassphrase(this.opts.store, this.opts.demo);
    rejectUnknownKeys(input.body, RESPOND_ALLOWED_KEYS);
    const confirmToken = parseNonEmptyString(input.body.confirmToken, "confirmToken", 128);
    const target = parseTarget(input.body.target);
    const choiceId = parseChoiceId(input.body.choiceId);
    const { message, interrupt } = parseDenyOptions(choiceId, input.body);

    const key = requestKey(target.connectionId, target.endpointGeneration, target.agentId, input.requestId);
    if (this.inFlight.has(key)) {
      throw httpError(409, "permission_response_in_progress", "permission.response_in_progress");
    }
    this.inFlight.add(key);
    try {
      const challenge = this.consumeChallenge(confirmToken, {
        sessionId: input.sessionId,
        taskId: input.taskId,
        target,
        requestId: input.requestId,
        choiceId,
        message,
        interrupt,
      });
      this.assertNotTombstoned(key);
      assertRealSitePassphrase(this.opts.store, this.opts.demo);
      const connection = this.validateTaskBindingAndHost(input.taskId, target);

      const lease = this.opts.bridge.captureChatSession(target.connectionId, target.endpointGeneration);
      if (!lease || !lease.isValid()) {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          choiceId,
          outcome: "not_sent",
          reason: "host_unreachable",
        });
        throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
      }
      const responder = readHumanPermissionResponder(lease.session);
      if (!responder) {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          choiceId,
          outcome: "not_sent",
          reason: "host_unsupported",
        });
        throw httpError(409, "permission_host_unsupported", "permission.host_unsupported");
      }

      let liveAgent: NormalizedAgent | null;
      try {
        liveAgent = await this.inspectLiveFenced(lease, target.agentId);
      } catch {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          choiceId,
          outcome: "not_sent",
          reason: "host_unreachable",
        });
        throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
      }

      const req = liveAgent?.pendingPermissions.find((item) => item.id === input.requestId);
      if (!req) {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          choiceId,
          outcome: "already_resolved",
        });
        await this.bestEffortRefresh(target.connectionId, target.agentId);
        throw httpError(409, "permission_already_resolved", "permission.already_resolved");
      }
      if (!req.fingerprint || req.fingerprint !== challenge.requestFingerprint) {
        await this.bestEffortRefresh(target.connectionId, target.agentId);
        throw httpError(409, "permission_request_changed", "permission.request_changed");
      }

      const resolved = this.resolveAllowedResponse(req, liveAgent!.provider, choiceId, message, interrupt);
      if (digestDecision(choiceId, resolved.resolvedResponse) !== challenge.decisionDigest) {
        throw httpError(409, "permission_request_changed", "permission.request_changed");
      }

      if (!lease.isValid()) {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          toolName: req.name,
          kind: req.kind,
          provider: req.provider ?? liveAgent!.provider,
          risk: resolved.risk,
          choiceId,
          outcome: "not_sent",
          reason: "lease_invalid",
        });
        throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
      }

      try {
        await responder(target.agentId, { requestId: input.requestId, response: resolved.resolvedResponse });
      } catch {
        this.recordAudit(input.actorName, connection, target, input.requestId, {
          taskId: input.taskId,
          toolName: req.name,
          kind: req.kind,
          provider: req.provider ?? liveAgent!.provider,
          risk: resolved.risk,
          choiceId,
          selectedActionId: resolved.resolvedResponse.selectedActionId ?? null,
          outcome: "not_sent",
          reason: "send_failed",
        });
        throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
      }

      // Wire write completed; record tombstone immediately so duplicate challenges are blocked.
      this.recordTombstone(key);

      let outcome: PermissionRespondOutcome = "sent_unconfirmed";
      let verifiedAgent: NormalizedAgent | null = null;
      for (const waitMs of this.verifyDelaysMs) {
        if (!lease.isValid()) break;
        await delay(waitMs);
        if (!lease.isValid()) break;
        try {
          const refreshed = await lease.inspectLive(target.agentId);
          if (!lease.isValid()) break;
          const stillPending = refreshed?.pendingPermissions.some((item) => item.id === input.requestId) ?? false;
          if (!stillPending) {
            outcome = "resolved";
            verifiedAgent = refreshed;
            this.sentTombstones.delete(key);
            break;
          }
        } catch {
          break;
        }
      }

      const known = this.opts.bridge.knownSecrets();
      const safeToolName = redactSensitiveText(req.name, known);
      this.recordAudit(input.actorName, connection, target, input.requestId, {
        taskId: input.taskId,
        toolName: safeToolName,
        kind: req.kind,
        provider: req.provider ?? liveAgent!.provider,
        risk: resolved.risk,
        choiceId,
        selectedActionId: resolved.resolvedResponse.selectedActionId ?? null,
        outcome,
      });
      this.recordTaskActivity(input.taskId, input.actorName, safeToolName, choiceId, outcome);

      if (outcome === "resolved") {
        await this.bestEffortRefresh(target.connectionId, target.agentId);
        if (target.bindingKind === "dispatch" && verifiedAgent) {
          this.opts.onDispatchResolved?.({
            taskId: input.taskId,
            dispatchId: target.bindingId,
            connectionId: target.connectionId,
            agentId: target.agentId,
            observedAgent: verifiedAgent,
          });
        }
      }

      return { outcome, requestId: input.requestId, choiceId };
    } finally {
      this.inFlight.delete(key);
    }
  }

  private validateTaskBindingAndHost(taskId: string, target: HumanPermissionTargetDto): ConnectionRow {
    const task = this.opts.store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    if (task.status === "closed" || task.workflow_state === "closed" || task.status === "done" || task.workflow_state === "completed") {
      throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
    }

    if (this.opts.store.workflow.taskHasStages(task.id)) {
      if (target.bindingKind !== "stage_run" || !task.current_run_id || target.bindingId !== task.current_run_id) {
        throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
      }
      const run = this.opts.store.runs.getStageRun(task.current_run_id);
      if (
        !run
        || !OPEN_STAGE_RUN_STATUSES.has(run.status)
        || run.driver_type !== "paseo"
        || run.connection_id !== target.connectionId
        || run.paseo_agent_id !== target.agentId
        || run.paseo_endpoint_generation !== target.endpointGeneration
      ) {
        throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
      }
    } else {
      if (target.bindingKind !== "dispatch") {
        throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
      }
      const dispatches = this.opts.store.tasks.listDispatches(task.id);
      const latest = dispatches[0];
      if (
        !latest
        || latest.id !== target.bindingId
        || latest.state !== "permission"
        || latest.connection_id !== target.connectionId
        || latest.agent_id !== target.agentId
      ) {
        throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
      }
    }

    const connection = this.opts.store.connections.getConnection(target.connectionId);
    if (!connection || connection.driver_type !== "paseo") {
      throw httpError(409, "permission_target_not_bound", "permission.target_not_bound");
    }
    if (connection.allow_human_permission_proxy !== 1) {
      throw httpError(403, "permission_proxy_disabled", "permission.host_disabled");
    }
    if (connection.endpoint_generation !== target.endpointGeneration) {
      throw httpError(409, "permission_target_stale", "permission.target_stale");
    }
    return connection;
  }

  private resolveAllowedResponse(
    req: NormalizedPendingPermission,
    agentProvider: string,
    choiceId: PermissionChoiceId,
    message: string | undefined,
    interrupt: boolean | undefined,
  ): { resolvedResponse: ResolvedPermissionResponse; risk: "read_only" | "high"; holdMs: 0 | 500 } {
    const resolved = resolvePermissionChoices(req, agentProvider);
    if (choiceId === "allow") {
      if (!resolved.allow.ok) {
        throw httpError(403, "permission_choice_not_allowed", "permission.choice_not_allowed");
      }
      return { resolvedResponse: resolved.allow.response, risk: resolved.risk, holdMs: resolved.holdMs };
    }
    if (!resolved.deny.ok) {
      throw httpError(403, "permission_choice_not_allowed", "permission.choice_not_allowed");
    }
    const response: Extract<ResolvedPermissionResponse, { behavior: "deny" }> = {
      ...resolved.deny.response,
      ...(message !== undefined ? { message } : {}),
      ...(interrupt !== undefined ? { interrupt } : {}),
    };
    return { resolvedResponse: response, risk: resolved.risk, holdMs: resolved.holdMs };
  }

  private captureFencedLease(connectionId: string, endpointGeneration: number) {
    const lease = this.opts.bridge.captureChatSession(connectionId, endpointGeneration);
    if (!lease || !lease.isValid()) {
      throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
    }
    return lease;
  }

  private async inspectLiveFenced(
    lease: NonNullable<ReturnType<PaseoBridge["captureChatSession"]>>,
    agentId: string,
  ): Promise<NormalizedAgent | null> {
    if (!lease.isValid()) throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
    let live: NormalizedAgent | null;
    try {
      live = await lease.inspectLive(agentId);
    } catch {
      throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
    }
    if (!lease.isValid()) throw httpError(409, "permission_host_unreachable", "permission.host_unreachable");
    return live;
  }

  private async bestEffortRefresh(connectionId: string, agentId: string): Promise<void> {
    await this.opts.bridge.inspect(connectionId, agentId).catch(() => undefined);
  }

  private consumeChallenge(
    token: string,
    expected: {
      sessionId: string;
      taskId: string;
      target: HumanPermissionTargetDto;
      requestId: string;
      choiceId: PermissionChoiceId;
      message: string | undefined;
      interrupt: boolean | undefined;
    },
  ): StoredChallenge {
    const entry = this.challenges.get(token);
    if (!entry) throw httpError(409, "permission_challenge_invalid", "permission.challenge_invalid");
    const nowMs = this.now();
    if (entry.expiresAtMs <= nowMs) {
      this.challenges.delete(token);
      throw httpError(409, "permission_challenge_invalid", "permission.challenge_invalid");
    }
    if (entry.sessionId !== expected.sessionId) {
      throw httpError(409, "permission_challenge_invalid", "permission.challenge_invalid");
    }
    // Atomic single-use deletion once session ownership matches.
    this.challenges.delete(token);
    if (
      entry.taskId !== expected.taskId
      || entry.requestId !== expected.requestId
      || entry.choiceId !== expected.choiceId
      || entry.message !== expected.message
      || entry.interrupt !== expected.interrupt
      || !targetsEqual(entry.target, expected.target)
    ) {
      throw httpError(409, "permission_challenge_invalid", "permission.challenge_invalid");
    }
    return entry;
  }

  private pruneChallenges(nowMs: number): void {
    for (const [token, entry] of this.challenges) {
      if (entry.expiresAtMs <= nowMs) this.challenges.delete(token);
    }
    while (this.challenges.size >= MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (!oldest) break;
      this.challenges.delete(oldest);
    }
  }

  private assertNotTombstoned(key: string): void {
    const expires = this.sentTombstones.get(key);
    if (expires === undefined) return;
    if (expires <= this.now()) {
      this.sentTombstones.delete(key);
      return;
    }
    throw httpError(409, "permission_response_in_progress", "permission.response_in_progress");
  }

  private assertNotInFlightOrTombstoned(key: string): void {
    if (this.inFlight.has(key)) {
      throw httpError(409, "permission_response_in_progress", "permission.response_in_progress");
    }
    this.assertNotTombstoned(key);
  }

  private recordTombstone(key: string): void {
    const nowMs = this.now();
    for (const [entryKey, expires] of this.sentTombstones) {
      if (expires <= nowMs) this.sentTombstones.delete(entryKey);
    }
    while (this.sentTombstones.size >= MAX_TOMBSTONES) {
      const oldest = this.sentTombstones.keys().next().value;
      if (!oldest) break;
      this.sentTombstones.delete(oldest);
    }
    this.sentTombstones.set(key, nowMs + TOMBSTONE_TTL_MS);
  }

  private recordAudit(
    actorName: string,
    connection: ConnectionRow,
    target: HumanPermissionTargetDto,
    requestId: string,
    extra: Record<string, unknown>,
  ): void {
    const now = new Date(this.now()).toISOString();
    this.opts.store.audit.insert(
      "paseo_permission.responded",
      { id: connection.id, name: connection.name },
      { actorType: "human", actorName, actorTokenId: null, entry: "human_rest" },
      {
        bindingKind: target.bindingKind,
        bindingId: target.bindingId,
        connectionId: target.connectionId,
        endpointGeneration: target.endpointGeneration,
        agentId: target.agentId,
        requestId,
        ...extra,
      },
      now,
    );
  }

  private recordTaskActivity(
    taskId: string,
    actorName: string,
    safeToolName: string,
    choiceId: PermissionChoiceId,
    outcome: PermissionRespondOutcome,
  ): void {
    const now = new Date(this.now()).toISOString();
    const actionLabel = choiceId === "allow" ? "放行" : "拒绝";
    const statusNote = outcome === "resolved" ? "请求已不再待批。" : "已发送，等待 Paseo 确认。";
    this.opts.store.collaboration.insertActivity({
      id: newId("act"),
      task_id: taskId,
      actor_type: "human",
      actor_name: actorName,
      kind: "permission_responded",
      body: `站内提交了工具权限${actionLabel}（${safeToolName}），${statusNote}`,
      created_at: now,
    });
  }
}
