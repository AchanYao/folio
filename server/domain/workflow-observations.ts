import type { NormalizedAgent } from "@shared/dto/connection.js";
import type {
  CommandOutcome,
  ClosedTurnInspection,
  ObservationAnswer,
  ObservationTarget,
  ObservationTicket,
  PromptTurn,
  SettledTurnIdentity,
  SettledTurnUsageProof,
  WaitReceipt,
  WorkflowConnectionState,
  WorkflowObservation,
  WorkflowObservationPaseoPort,
} from "./ports/paseo.js";
import { redactSensitiveText } from "../redact.js";
import { commandFailureKind } from "./ports/paseo-helpers.js";

type Link = WorkflowConnectionState & { generation: number };
type Check = { ticket: ObservationTicket; inFlight: boolean };

/** Owns the live RPC boundary. In particular, a missing RPC reply is not an Agent result. */
export class WorkflowObservations {
  private links = new Map<string, Link>();
  private firstDirectory = new Set<string>();
  private checks = new Map<string, Check>();
  private retries = new Map<string, { timer?: NodeJS.Timeout; attempt: number }>();
  private sequence = 0;
  private closed = false;
  private unsubscribers: Array<() => void>;

  constructor(
    private bridge: WorkflowObservationPaseoPort,
    private publish: (event: WorkflowObservation) => void | Promise<void>,
    private hooks?: { onReconnect?: () => void },
  ) {
    this.unsubscribers = [
      bridge.onWorkflowConnectionState((connectionId, state) => {
        const previous = this.links.get(connectionId);
        if (previous?.phase === state.phase && previous.ready === state.ready) return;
        const generation = (previous?.generation ?? 0) + (previous?.phase !== state.phase || previous?.ready && !state.ready ? 1 : 0);
        this.links.set(connectionId, { ...state, generation });
        if (state.ready && !previous?.ready) this.firstDirectory.add(connectionId);
        if (previous && (previous.ready && !state.ready || previous.phase === "connected" && state.phase !== "connected")) {
          this.hooks?.onReconnect?.();
        }
        if (!previous || previous.generation !== generation) {
          const reason = state.reason ? this.safe(state.reason) : null;
          const code = reason?.match(/\bcode\s*[=:]?\s*(1\d{3})\b/i)?.[1];
          console.info(JSON.stringify({ event: "paseo_connection", connectionId, generation, from: previous?.phase ?? "idle",
            to: state.phase, closeCode: code ? Number(code) : null, reason, reconnectAttempt: state.retryAttempt, at: new Date().toISOString() }));
        }
        void this.emit({ kind: "connection", connectionId, generation, state });
      }),
      bridge.onAgentsUpdate((connectionId, agents) => {
        const link = this.link(connectionId);
        if (link.ready) void this.emit({ kind: "directory", connectionId, generation: link.generation, agents, first: this.firstDirectory.delete(connectionId) });
      }),
    ];
  }

  close(): void {
    this.closed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const runId of this.retries.keys()) this.clearRetry(runId);
    this.checks.clear();
  }

  private safe(text: string): string {
    return redactSensitiveText(text.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, "[url redacted]"), this.bridge.knownSecrets());
  }

  private async emit(event: WorkflowObservation): Promise<void> {
    if (this.closed) return;
    try {
      await this.publish(event);
    } catch (error) {
      console.error("[folio] workflow observation", error instanceof Error ? error.name : "error");
    }
  }

  private link(connectionId: string): Link {
    const known = this.links.get(connectionId);
    if (known) return known;
    const link = { ...this.bridge.workflowConnectionState(connectionId), generation: 0 };
    this.links.set(connectionId, link);
    return link;
  }

  ready(connectionId: string): boolean {
    return !this.closed && this.bridge.sampleWorkflowConnection(connectionId).ready;
  }

  connectionGeneration(connectionId: string): number {
    return this.link(connectionId).generation;
  }

  async command<T>(call: () => Promise<T>): Promise<CommandOutcome<T>> {
    try {
      return { kind: "accepted", value: await call() };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Paseo 请求失败。";
      return { kind: commandFailureKind(error), reason: this.safe(message) };
    }
  }

  currentConnection(connectionId: string, generation: number): boolean {
    return !this.closed && this.ready(connectionId) && this.link(connectionId).generation === generation;
  }

  observedConnectionCurrent(connectionId: string, generation: number): boolean {
    const link = this.link(connectionId);
    return !this.closed && link.ready && link.generation === generation;
  }

  current(ticket: ObservationTicket): boolean {
    return this.currentConnection(ticket.connectionId, ticket.generation)
      && (this.checks.get(ticket.runId)?.ticket.check ?? 0) === ticket.check;
  }

  ticket(target: ObservationTarget): ObservationTicket {
    return { ...target, generation: this.link(target.connectionId).generation, check: this.checks.get(target.runId)?.ticket.check ?? 0 };
  }

  verifying(runId: string): boolean {
    const check = this.checks.get(runId);
    return Boolean(check?.inFlight && this.current(check.ticket));
  }

  retryPending(runId: string): boolean {
    return this.retries.get(runId)?.timer != null;
  }

  accept(ticket: ObservationTicket, agent: NormalizedAgent): void {
    if (this.current(ticket) && agent.id === ticket.agentId) this.bridge.acceptWorkflowObservation(ticket.connectionId, agent);
  }

  wait(target: ObservationTarget, serial: number, timeoutMs: number): void {
    const ticket = this.ticket(target);
    void this.read(() => this.bridge.wait(target.connectionId, target.agentId, timeoutMs)).then((answer) =>
      this.emit({ kind: "wait", ticket, serial, answer }));
  }

  verify(target: ObservationTarget, supersede = false, finish?: WaitReceipt): Promise<"started" | "deduped" | "not_ready"> {
    if (this.closed || !this.ready(target.connectionId)) return Promise.resolve("not_ready");
    const previous = this.checks.get(target.runId);
    const ticket = this.ticket(target);
    if (!supersede && previous?.inFlight && previous.ticket.generation === ticket.generation
      && previous.ticket.agentId === ticket.agentId && previous.ticket.candidateIndex === ticket.candidateIndex
      && previous.ticket.turnGeneration === ticket.turnGeneration) return Promise.resolve("deduped");
    ticket.check = ++this.sequence;
    const check = { ticket, inFlight: true };
    this.checks.set(target.runId, check);
    // A new read replaces a redundant timer, but a failure on this same ready
    // generation must keep climbing the backoff. Only a real reconnect resets it.
    this.disarmRetry(target.runId);
    return this.read(() => this.bridge.inspectLive(ticket.connectionId, ticket.agentId))
      .then((answer) => this.emit({ kind: "check", ticket, answer, finish }))
      .finally(() => { check.inFlight = false; })
      .then(() => "started" as const);
  }

  newerCheck(ticket: ObservationTicket): boolean {
    const next = this.checks.get(ticket.runId)?.ticket;
    return Boolean(next && next.check > ticket.check && this.current(next));
  }

  async directory(connectionId: string): Promise<ObservationAnswer<NormalizedAgent[]>> {
    return this.readCurrent(connectionId, () => this.bridge.listAgentsLive(connectionId));
  }

  async inspect(connectionId: string, agentId: string): Promise<ObservationAnswer<NormalizedAgent | null>> {
    return this.readCurrent(connectionId, () => this.bridge.inspectLive(connectionId, agentId));
  }

  async matchPromptTurn(connectionId: string, agentId: string, messageId: string, expected: PromptTurn, endpointGeneration: number): Promise<ObservationAnswer<string | null>> {
    return this.readCurrent(connectionId, () => this.bridge.matchPromptTurn(connectionId, agentId, messageId, expected, endpointGeneration));
  }

  openingPrompt(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number) {
    return this.readCurrent(connectionId, () => this.bridge.openingPrompt(connectionId, snapshot, endpointGeneration));
  }

  parkedTurnHumanMessages(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number) {
    const read = this.bridge.parkedTurnHumanMessages;
    if (!read) return undefined;
    return this.readCurrent(connectionId, () => read.call(this.bridge, connectionId, snapshot, endpointGeneration));
  }

  async inspectClosedTurn(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number): Promise<ObservationAnswer<ClosedTurnInspection>> {
    return this.readCurrent(connectionId, () => this.bridge.inspectClosedTurn(connectionId, snapshot, endpointGeneration));
  }

  verifySettledTurnUsage(connectionId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity, endpointGeneration: number): Promise<ObservationAnswer<SettledTurnUsageProof>> {
    return this.readCurrent(connectionId, () => this.bridge.verifySettledTurnUsage(connectionId, snapshot, identity, endpointGeneration));
  }

  private async readCurrent<T>(connectionId: string, call: () => Promise<T>): Promise<ObservationAnswer<T>> {
    if (this.closed) return { ok: false, reason: "连接尚未就绪。", unreachable: true };
    const { generation } = this.link(connectionId);
    if (!this.currentConnection(connectionId, generation)) return { ok: false, reason: "连接尚未就绪。", unreachable: true };
    const answer = await this.read(call);
    if (this.closed) return { ok: false, reason: "查证期间连接已变化。", unreachable: true };
    return this.currentConnection(connectionId, generation) ? answer
      : { ok: false, reason: "查证期间连接已变化。", unreachable: !this.ready(connectionId) };
  }

  private async read<T>(call: () => Promise<T>): Promise<ObservationAnswer<T>> {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      return { ok: false, unreachable: commandFailureKind(error) !== "rejected",
        reason: this.safe(error instanceof Error ? error.message : "未收到 Paseo 答复。") };
    }
  }

  retry(runId: string, baseMs: number): void {
    const previous = this.retries.get(runId);
    if (this.closed || previous?.timer) return;
    const entry = { attempt: Math.min(16, (previous?.attempt ?? 0) + 1), timer: undefined as NodeJS.Timeout | undefined };
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.emit({ kind: "retry", runId });
    }, Math.min(60_000, baseMs * 2 ** (entry.attempt - 1)));
    entry.timer.unref();
    this.retries.set(runId, entry);
  }

  clearRetry(runId: string): void {
    clearTimeout(this.retries.get(runId)?.timer);
    this.retries.delete(runId);
  }

  private disarmRetry(runId: string): void {
    const entry = this.retries.get(runId);
    if (!entry?.timer) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  forget(runId: string): void {
    this.clearRetry(runId);
    this.checks.delete(runId);
  }
}
