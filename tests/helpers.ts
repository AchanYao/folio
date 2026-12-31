import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ResolvedPermissionResponse } from "@shared/permission-proxy.js";
import { registerHumanPermissionResponder } from "../server/paseo/human-permission-transport.js";
import type { ResourcePoolDto, ResourcePoolRelease, ResourcePoolScope } from "@shared/resource-pools.js";
import { normalizeWorkspaceLabelName, workspaceLabelKey, type PaseoWorkspaceLabelColor } from "@shared/paseo-workspace-labels.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { computeUsageSnapshot } from "../server/domain/resource-pools/demand.js";
import { readSchedulingSettings, saveSchedulingSettings } from "../server/scheduling-settings.js";
import { FolioStore } from "../server/store/index.js";
import { hashSecret, hashToken, newId } from "../server/crypto.js";
import { completeCatalogProjects, type DeskSession, type BranchSuggestions, type CreateAgentOptions, type CreatedAgent, type HistoryAgentListing, type HistoryAgentRecord, type ProviderSwitchCall, type TimelineExcerptLimits, type WaitReceipt } from "../server/paseo/official.js";
import { IncompleteArchiveDirectory, type CatalogProject, type ClosedTurnInspection, type CreationInspectResult, type MessageDeliveryCheck, type MessageDeliveryCheckOptions, type PaseoCatalog, type PromptTurn, type SetWorkspaceLabelResult, type SetWorkspaceTitleResult, type SwitchAgentModelOptions, type SwitchAgentProviderOptions, type TimelineExcerpt, type WorkspaceLabelsInspection, type WorkspaceLabelSpec, type WorkspaceTitleInspection } from "../server/domain/ports/paseo.js";
import { conversationMessages, takeConversationExcerpt } from "../server/paseo/history-excerpt.js";
import { extractRawTimeoutDiagnosticTimeline, type RawTimeoutDiagnosticTimelineItem, type TimeoutDiagnosticTimelineProjection } from "../server/paseo/timeout-diagnostics.js";
import { matchDeliveryCandidate } from "../server/paseo/message-delivery.js";
import type { ScheduleCreateInput, ScheduleRecordRaw, ScheduleRunRaw, ScheduleUpdateInput } from "../server/paseo/schedule-session.js";
import { normalizeNewAgentConfig, splitProviderModel } from "../server/paseo/schedule-session.js";
import type { SettledTurnIdentity, SettledTurnUsageProof } from "../server/domain/ports/paseo.js";

export class FakeSession implements DeskSession {
  state: { status: string; reason?: string } = { status: "idle" };
  agents: NormalizedAgent[] = [];
  sends: Array<{ id: string; text: string; messageId: string; behavior: string }> = [];
  waits: WaitReceipt[] = [];
  listCalls = 0;
  permissionCalls = 0;
  humanPermissionResponses: Array<{ agentId: string; requestId: string; response: ResolvedPermissionResponse }> = [];
  compatWarning: string | null = null;
  failSend: unknown = null;
  sendGate: Promise<void> | null = null;
  onSendStarted: (() => void) | null = null;
  sendScript: Array<"ok" | Error> = [];
  queuedMessages = new Map<string, Array<{ id: string; text?: string; enqueuedAt?: string }>>();
  timelineMessageIds = new Map<string, Array<{ clientMessageId: string; text?: string; timestamp?: string | null }>>();
  deliveryInspectOverride: ((agentId: string, options: MessageDeliveryCheckOptions) => Promise<MessageDeliveryCheck> | MessageDeliveryCheck) | null = null;
  enforceReceiptConflict = false;
  resolveByTitle = false;
  holdWaits = false;
  failSwitch = false;
  failCreate: unknown = null;
  failCatalog: unknown = null;
  createdWorkspaceId: string | null = "workspace_1";
  revealWorkspaceId: string | null = null;
  failList: unknown = null;
  failConnect: unknown = null;
  refreshCalls = 0;
  refreshGate: Promise<void> | null = null;
  listGate: Promise<void> | null = null;
  agentGate: Promise<void> | null = null;
  subscribeCalls = 0;
  creates: Array<{ agentId: string; options: CreateAgentOptions }> = [];
  archivedAgents: string[] = [];
  archivedWorkspaces: string[] = [];
  archiveAgentHook?: (id: string) => Promise<void> | void;
  archiveWorkspaceHook?: (id: string) => Promise<string | null> | string | null;
  switches: Array<{ agentId: string; options: SwitchAgentModelOptions }> = [];
  /** `false` is a connected host that does not advertise provider switching. `null` means the handshake is unknown. */
  providerSwitchSupported: boolean | null = false;
  /** `false` is a connected host without `features.workspaceLabels`. Enable in workspace-label tests. */
  workspaceLabelsSupported: boolean | null = false;
  workspaceLabels = new Map<string, string[]>();
  workspaceLabelCatalog: Array<{ name: string; color: PaseoWorkspaceLabelColor }> = [];
  missingWorkspaces = new Set<string>();
  workspaceLabelCalls: Array<{ op: "inspect" | "set"; workspaceId: string; label?: WorkspaceLabelSpec; assigned?: boolean }> = [];
  failWorkspaceLabelInspect: unknown = null;
  failWorkspaceLabelSet: unknown = null;
  workspaceLabelInspectGate: Promise<void> | null = null;
  workspaceLabelSetGate: Promise<void> | null = null;
  workspaceTitles = new Map<string, string | null>();
  workspaceTitleCalls: Array<{ op: "inspect" | "set"; workspaceId: string; title?: string }> = [];
  failWorkspaceTitleInspect: unknown = null;
  failWorkspaceTitleSet: unknown = null;
  workspaceTitleInspectGate: Promise<void> | null = null;
  workspaceTitleSetGate: Promise<void> | null = null;
  updatedAgentLabels: Array<{ agentId: string; labels: Record<string, string> }> = [];
  failUpdateAgentLabels: unknown = null;
  updateAgentLabelsGate: Promise<void> | null = null;
  providerSwitchScript: Array<"accept" | "accepted-idle" | "accept-detached" | "reject" | "busy" | "permission" | "unknown" | "unknown-landed" | "unknown-finished" | "unknown-idle" | "unknown-human" | "unknown-permission" | "not_sent"> = [];
  providerSwitches: Array<{ agentId: string; provider: string; text: string; messageId: string }> = [];
  providerSwitchGate: Promise<void> | null = null;
  providerSwitchStarted: (() => void) | null = null;
  onProviderSwitchFinished: (() => void) | null = null;
  /** Latest opener already on an idle timeline. Null means the tail could not be read. */
  idleOpener: { messageId: string | null } | null = null;
  openingPromptUnknown = false;
  /** Scripted tail inspections for resumable closed turns. Empty falls back to `closedTurn`. */
  closedTurns: Array<ClosedTurnInspection | Error> = [];
  closedTurn: ClosedTurnInspection = { kind: "finished", lastMessage: null };
  async verifySettledTurnUsage(_agentId: string, _agent: NormalizedAgent, _identity: SettledTurnIdentity): Promise<SettledTurnUsageProof> { return { kind: "inconclusive" }; }
  /** Recent chat lines the host would hand to the next provider. Folio must not copy them into the continuation. */
  transcript: string[] = [];
  providerHandoff: { agentId: string; included: string[]; text: string } | null = null;
  nextUsageScope: string | null = null;
  catalog: PaseoCatalog = { providers: [], workspaces: [] };
  catalogCalls = 0;
  catalogProjectCalls = 0;
  defaultTaskDirectoryPath: string | null = null;
  defaultTaskDirectoryResults: Array<string | null> = [];
  defaultTaskDirectoryCalls = 0;
  /** Shifted once per listCatalog call, before the host result is returned. */
  catalogGates: Array<Promise<void>> = [];
  /** Shifted once per listCatalog call. An Error fails that call after its gate. */
  catalogResults: Array<PaseoCatalog | Error> = [];
  branchSuggestions: BranchSuggestions = { branches: [], error: null };
  branchCalls: Array<{ cwd: string; limit: number; query?: string; refMode?: string }> = [];
  schedules: ScheduleRecordRaw[] = [];
  failSchedules: unknown = null;
  failUpdate: unknown = null;
  private agentSeq = 0;
  private scheduleSeq = 0;
  private agentListeners: Array<(agents: NormalizedAgent[]) => void> = [];
  private waiters: Array<(result: { status: "idle" | "error" | "permission" | "timeout"; error: string | null; lastMessage: string | null }) => void> = [];
  switchGate: Promise<void> | null = null;
  createGate: Promise<void> | null = null;
  connectGate: Promise<void> | null = null;

  async connect(): Promise<void> {
    if (this.failConnect) throw this.failConnect;
    if (this.connectGate) await this.connectGate;
    this.state = { status: "connected" };
  }

  async close(): Promise<void> {
    this.state = { status: "disposed" };
  }

  getConnectionState(): { status: string; reason?: string } {
    return this.state;
  }

  serverId: string | null = null;
  creationLifecycle = false;
  creationReads: string[] = [];
  /** Shifted once per supported ledger read. Empty falls through to `creationSticky`, then "no record". */
  creationScript: Array<CreationInspectResult | Error> = [];
  creationSticky: CreationInspectResult | null = null;
  /** When set, `listAgents({ includeArchived: true })` returns this catalog instead of `agents`. */
  archivedCatalog: NormalizedAgent[] | "incomplete" | null = null;

  getServerId(): string | null {
    const trimmed = this.serverId?.trim() ?? "";
    return trimmed || null;
  }

  async listAgents(options?: { includeBackground?: true; includeArchived?: true }): Promise<NormalizedAgent[]> {
    this.listCalls += 1;
    if (this.listGate) await this.listGate;
    if (options?.includeArchived) {
      if (this.archivedCatalog === "incomplete") throw new IncompleteArchiveDirectory();
      return this.archivedCatalog ?? this.agents;
    }
    if (this.failList) throw this.failList;
    return this.agents;
  }

  /** When set, history listing uses these records instead of `agents`. */
  historyRecords: HistoryAgentRecord[] | null = null;
  failHistory: unknown = null;
  timelineItems = new Map<string, Array<{ type?: string; text?: string; timestamp?: string | null } & RawTimeoutDiagnosticTimelineItem>>();

  async listHistoryAgents(options: { includeArchived: boolean; includeBackground: boolean; maxPages: number }): Promise<HistoryAgentListing> {
    if (this.failHistory) throw this.failHistory;
    const source = this.historyRecords ?? this.agents.map((agent) => ({ agent, project: null }));
    const visible = source.filter((item) => (options.includeArchived || !item.agent.archivedAt) && (options.includeBackground || !item.agent.background));
    const cap = Math.min(5, Math.max(1, Math.floor(options.maxPages) || 1)) * 200;
    return { agents: visible.slice(0, cap), truncated: visible.length > cap };
  }

  async readAgentTimelineExcerpt(agentId: string, limits?: TimelineExcerptLimits): Promise<TimelineExcerpt> {
    const agent = this.historyRecords?.find((item) => item.agent.id === agentId)?.agent ?? this.agents.find((item) => item.id === agentId);
    if (!agent) throw Object.assign(new Error("会话不存在。"), { code: "not_found" });
    const messages = conversationMessages((this.timelineItems.get(agentId) ?? []).map((item) => ({ item, timestamp: item.timestamp })));
    const taken = takeConversationExcerpt(messages, limits);
    return { agent, entries: taken.entries, truncated: taken.truncated };
  }

  async readTimeoutDiagnosticTimeline(agentId: string): Promise<TimeoutDiagnosticTimelineProjection | null> {
    const agent = this.historyRecords?.find((item) => item.agent.id === agentId)?.agent ?? this.agents.find((item) => item.id === agentId);
    if (!agent) return null;
    const raw = (this.timelineItems.get(agentId) ?? []).map((item) => ({ item, timestamp: item.timestamp ?? null }));
    const projected = extractRawTimeoutDiagnosticTimeline(raw);
    return { agent, toolCalls: projected.toolCalls, assistantSnippets: projected.assistantSnippets };
  }

  async inspectCreationLive(idempotencyKey: string, expectedServerId: string | null): Promise<CreationInspectResult> {
    this.creationReads.push(idempotencyKey);
    if (!this.creationLifecycle) return { supported: false };
    if (this.getConnectionState().status !== "connected") {
      throw Object.assign(new Error("这条连接当前不是实时的，没有核对创建账本。"), { code: "not_live" });
    }
    const live = this.getServerId();
    if (!live) throw Object.assign(new Error("无法确认宿主机身份，创建结果未知。"), { code: "unknown" });
    if (expectedServerId && expectedServerId !== live) {
      throw Object.assign(new Error("连接端点已变更，无法核对创建账本。"), { code: "not_live" });
    }
    const scripted = this.creationScript.shift();
    if (scripted instanceof Error) throw scripted;
    if (scripted) return scripted;
    if (this.creationSticky) return this.creationSticky;
    return { supported: true, snapshot: null, error: null };
  }

  async subscribeAgents(
    onAgents: (agents: NormalizedAgent[]) => void,
    onSubscription: (phase: "healthy" | "error", warning?: string) => void,
  ): Promise<() => Promise<void>> {
    this.subscribeCalls += 1;
    this.agentListeners.push(onAgents);
    if (this.agentGate) await this.agentGate;
    onAgents(this.agents);
    onSubscription("healthy", this.compatWarning ?? undefined);
    return async () => {
      this.agentListeners = this.agentListeners.filter((listener) => listener !== onAgents);
    };
  }

  async refreshAgent(agentId: string): Promise<NormalizedAgent | null> {
    this.refreshCalls += 1;
    if (this.refreshGate) await this.refreshGate;
    const agent = this.agents.find((item) => item.id === agentId)
      ?? (this.resolveByTitle ? this.agents.find((item) => item.title === agentId || item.id.startsWith(agentId)) : undefined)
      ?? null;
    if (!agent) return null;
    if (agent.workspaceId == null && this.revealWorkspaceId) return { ...agent, workspaceId: this.revealWorkspaceId };
    return agent;
  }

  pendingWaitCount(): number {
    return this.waiters.length;
  }

  submittedPrompts: Array<{ agentId: string; clientMessageId: string; turnId?: string }> = [];

  async openingPrompt(agentId: string, snapshot: NormalizedAgent): Promise<{ messageId: string | null } | null> {
    if (this.openingPromptUnknown) return null;
    const prompts = this.submittedPrompts.filter((prompt) => prompt.agentId === agentId);
    const turnId = snapshot.activeTurn?.turnId
      ?? ((snapshot.status === "error" || snapshot.status === "idle") ? prompts.at(-1)?.turnId ?? null : null);
    const prompt = turnId ? prompts.find((item) => item.turnId === turnId) : undefined;
    if (prompt) return { messageId: prompt.clientMessageId };
    if ((snapshot.status === "idle" || snapshot.status === "error") && this.idleOpener) return this.idleOpener;
    return null;
  }

  async parkedTurnHumanMessages(agentId: string, snapshot: NormalizedAgent): Promise<{ turnId: string; openerMessageId: string | null; humanMessageIds: string[] } | null> {
    if (this.openingPromptUnknown) return null;
    const prompts = this.submittedPrompts.filter((prompt) => prompt.agentId === agentId);
    const turnId = snapshot.activeTurn?.turnId
      ?? ((snapshot.status === "error" || snapshot.status === "idle") ? prompts.at(-1)?.turnId ?? null : null);
    if (!turnId) return null;
    const inTurn = prompts.filter((item) => item.turnId === turnId);
    if (inTurn.length === 0) return null;
    return {
      turnId,
      openerMessageId: inTurn[0]!.clientMessageId,
      humanMessageIds: inTurn.map((item) => item.clientMessageId),
    };
  }

  async inspectClosedTurn(_agentId: string, _snapshot: NormalizedAgent): Promise<ClosedTurnInspection> {
    const scripted = this.closedTurns.shift() ?? this.closedTurn;
    if (scripted instanceof Error) throw scripted;
    return scripted;
  }

  async matchPromptTurn(agentId: string, messageId: string, expected: PromptTurn): Promise<string | null> {
    const agent = await this.refreshAgent(agentId);
    if (!agent || agent.archivedAt) return null;
    const prompts = this.submittedPrompts.filter((prompt) => prompt.agentId === agentId);
    if (expected.kind === "active") return agent.status === "running" && agent.activeTurn?.turnId === expected.turnId
      && prompts.some((prompt) => prompt.clientMessageId === messageId && prompt.turnId === expected.turnId) ? expected.turnId : null;
    const seen = expected.snapshot;
    if (agent.status !== seen.status || agent.updatedAt !== seen.updatedAt || agent.lastError !== seen.lastError
      || (agent.activeTurn?.turnId ?? null) !== (seen.activeTurn?.turnId ?? null)) return null;
    let latest: string | null = agent.activeTurn?.turnId ?? null;
    let admitted: string | null = null;
    for (const prompt of prompts) {
      if (prompt.turnId && prompt.turnId === expected.previousTurnId) continue;
      if (prompt.turnId) latest = prompt.turnId;
      if (prompt.clientMessageId === messageId && prompt.turnId) admitted = prompt.turnId;
    }
    return admitted && latest && latest !== expected.previousTurnId ? latest : null;
  }

  async send(agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }): Promise<void> {
    this.onSendStarted?.();
    if (this.sendGate) await this.sendGate;
    const scripted = this.sendScript.shift();
    if (scripted instanceof Error) throw scripted;
    if (this.failSend) throw this.failSend;
    if (this.enforceReceiptConflict) {
      const existingQueue = (this.queuedMessages.get(agentId) ?? []).find((item) => item.id === options.messageId);
      const existingTimeline = (this.timelineMessageIds.get(agentId) ?? []).find((item) => item.clientMessageId === options.messageId);
      const existingText = existingQueue?.text ?? existingTimeline?.text;
      if (existingQueue || existingTimeline) {
        if (existingText === text) return;
        throw Object.assign(new Error("agent_request_key_conflict"), { code: "agent_request_key_conflict" });
      }
    }
    this.sends.push({ id: agentId, text, messageId: options.messageId, behavior: options.activeTurnBehavior });
    const list = this.timelineMessageIds.get(agentId) ?? [];
    list.push({ clientMessageId: options.messageId, text, timestamp: new Date().toISOString() });
    this.timelineMessageIds.set(agentId, list);
  }

  async inspectMessageDelivery(agentId: string, options: MessageDeliveryCheckOptions): Promise<MessageDeliveryCheck> {
    if (this.deliveryInspectOverride) return this.deliveryInspectOverride(agentId, options);
    let sawConflict = false;
    for (const item of this.queuedMessages.get(agentId) ?? []) {
      const ts = item.enqueuedAt ? Date.parse(item.enqueuedAt) : NaN;
      const matched = matchDeliveryCandidate(item.id, item.text, Number.isFinite(ts) ? ts : null, options);
      if (matched === "exact" || matched === "legacy") return { status: "confirmed", matchedLegacy: matched === "legacy", source: "queue" };
      if (matched === "conflict") sawConflict = true;
    }
    const entries = this.timelineMessageIds.get(agentId) ?? [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index]!;
      const ts = item.timestamp ? Date.parse(item.timestamp) : NaN;
      const matched = matchDeliveryCandidate(item.clientMessageId, item.text, Number.isFinite(ts) ? ts : null, options);
      if (matched === "exact" || matched === "legacy") return { status: "confirmed", matchedLegacy: matched === "legacy", source: "timeline" };
      if (matched === "conflict") sawConflict = true;
    }
    if (sawConflict) return { status: "conflict" };
    return { status: "not_found" };
  }

  async waitForFinish(): Promise<WaitReceipt> {
    const queued = this.waits.shift();
    if (queued) return queued;
    if (!this.holdWaits) return { status: "idle", error: null, lastMessage: "回合输出" };
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  releaseWait(result: WaitReceipt): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(result);
    else this.waits.push(result);
  }

  releaseAgentError(result: Omit<WaitReceipt, "status">, agentId = this.agents.at(-1)?.id): void {
    const agent = this.agents.find((item) => item.id === agentId);
    if (!agent) throw new Error("No live agent for the error receipt");
    Object.assign(agent, { status: "error", activeTurn: null, lastError: result.error });
    this.releaseWait({ ...result, status: "error" });
  }

  emitAgents(): void {
    for (const listener of this.agentListeners) listener([...this.agents]);
  }

  async createAgent(options: CreateAgentOptions): Promise<CreatedAgent> {
    if (this.failCreate) throw this.failCreate;
    if (this.createGate) await this.createGate;
    this.agentSeq += 1;
    const agentId = `agt_${this.agentSeq}`;
    const workspaceId = options.workspaceId ?? this.createdWorkspaceId;
    this.creates.push({ agentId, options });
    this.agents.push(sampleAgent({
      id: agentId,
      title: options.title,
      cwd: options.cwd,
      provider: options.provider,
      status: "running",
      labels: options.labels,
      workspaceId,
    }));
    this.emitAgents();
    return { agentId, title: options.title, status: "running", workspaceId, cwd: options.cwd };
  }

  async archiveAgent(agentId: string) {
    this.archivedAgents.push(agentId);
    await this.archiveAgentHook?.(agentId);
    this.agents = this.agents.filter((agent) => agent.id !== agentId);
    return { archivedAt: new Date().toISOString() };
  }

  async archiveWorkspace(workspaceId: string) {
    this.archivedWorkspaces.push(workspaceId);
    const error = await this.archiveWorkspaceHook?.(workspaceId) ?? null;
    if (!error) this.agents = this.agents.filter((agent) => agent.workspaceId !== workspaceId);
    return { workspaceId, archivedAt: error ? null : new Date().toISOString(), error };
  }

  async switchAgentModel(agentId: string, options: SwitchAgentModelOptions): Promise<void> {
    this.switches.push({ agentId, options });
    if (this.switchGate) await this.switchGate;
    if (this.failSwitch) throw new Error("switch failed");
  }

  async updateAgentLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    if (this.updateAgentLabelsGate) await this.updateAgentLabelsGate;
    if (this.state.status !== "connected") throw Object.assign(new Error("Transport not connected"), { code: "not_live" });
    if (this.failUpdateAgentLabels) throw this.failUpdateAgentLabels;
    this.updatedAgentLabels.push({ agentId, labels: { ...labels } });
    const existing = this.agents.find((item) => item.id === agentId);
    if (existing) {
      existing.labels = { ...(existing.labels ?? {}), ...labels };
    }
  }

  providerSwitching(): boolean | null {
    if (this.state.status !== "connected") return null;
    return this.providerSwitchSupported;
  }

  supportsWorkspaceLabels(): boolean | null {
    if (this.state.status !== "connected") return null;
    return this.workspaceLabelsSupported;
  }

  async inspectWorkspaceLabels(workspaceId: string): Promise<WorkspaceLabelsInspection> {
    this.workspaceLabelCalls.push({ op: "inspect", workspaceId });
    if (this.workspaceLabelInspectGate) await this.workspaceLabelInspectGate;
    if (this.state.status !== "connected") throw Object.assign(new Error("not connected"), { code: "not_live" });
    if (this.workspaceLabelsSupported !== true) throw Object.assign(new Error("unsupported"), { code: "unsupported" });
    if (this.failWorkspaceLabelInspect) throw this.failWorkspaceLabelInspect;
    if (this.missingWorkspaces.has(workspaceId) || this.archivedWorkspaces.includes(workspaceId)) {
      return { found: false, labels: [] };
    }
    return { found: true, labels: [...(this.workspaceLabels.get(workspaceId) ?? [])] };
  }

  async setWorkspaceLabel(workspaceId: string, label: WorkspaceLabelSpec, assigned: boolean): Promise<SetWorkspaceLabelResult> {
    this.workspaceLabelCalls.push({ op: "set", workspaceId, label: { ...label }, assigned });
    if (this.workspaceLabelSetGate) await this.workspaceLabelSetGate;
    if (this.state.status !== "connected") throw Object.assign(new Error("not connected"), { code: "not_live" });
    if (this.workspaceLabelsSupported !== true) throw Object.assign(new Error("unsupported"), { code: "unsupported" });
    if (this.failWorkspaceLabelSet) throw this.failWorkspaceLabelSet;
    if (this.missingWorkspaces.has(workspaceId) || this.archivedWorkspaces.includes(workspaceId)) {
      return { found: false, label: null, workspaceLabels: [] };
    }
    const normalized = normalizeWorkspaceLabelName(label.name);
    const key = workspaceLabelKey(normalized);
    let definition = this.workspaceLabelCatalog.find((item) => workspaceLabelKey(item.name) === key);
    if (!definition) {
      definition = { name: normalized, color: label.color };
      this.workspaceLabelCatalog.push(definition);
    }
    const current = [...(this.workspaceLabels.get(workspaceId) ?? [])];
    const filtered = current.filter((item) => workspaceLabelKey(item) !== key);
    const next = assigned ? [...filtered, definition.name] : filtered;
    this.workspaceLabels.set(workspaceId, next);
    return { found: true, label: { ...definition }, workspaceLabels: [...next] };
  }

  async inspectWorkspaceTitle(workspaceId: string): Promise<WorkspaceTitleInspection> {
    this.workspaceTitleCalls.push({ op: "inspect", workspaceId });
    if (this.workspaceTitleInspectGate) await this.workspaceTitleInspectGate;
    if (this.state.status !== "connected") throw Object.assign(new Error("not connected"), { code: "not_live" });
    if (this.failWorkspaceTitleInspect) throw this.failWorkspaceTitleInspect;
    if (this.missingWorkspaces.has(workspaceId) || this.archivedWorkspaces.includes(workspaceId)) {
      return { found: false, title: null };
    }
    return { found: true, title: this.workspaceTitles.get(workspaceId) ?? null };
  }

  async setWorkspaceTitle(workspaceId: string, title: string): Promise<SetWorkspaceTitleResult> {
    this.workspaceTitleCalls.push({ op: "set", workspaceId, title });
    if (this.workspaceTitleSetGate) await this.workspaceTitleSetGate;
    if (this.state.status !== "connected") throw Object.assign(new Error("not connected"), { code: "not_live" });
    if (this.failWorkspaceTitleSet) throw this.failWorkspaceTitleSet;
    if (this.missingWorkspaces.has(workspaceId) || this.archivedWorkspaces.includes(workspaceId)) {
      return { found: false, title: null };
    }
    this.workspaceTitles.set(workspaceId, title);
    return { found: true, title };
  }

  async switchAgentProvider(agentId: string, options: SwitchAgentProviderOptions): Promise<ProviderSwitchCall> {
    try {
      this.providerSwitchStarted?.();
      this.providerSwitchStarted = null;
      if (this.providerSwitchGate) await this.providerSwitchGate;
      const script = this.providerSwitchScript.shift() ?? "accept";
      if (script === "not_sent") {
        throw Object.assign(new Error("Transport not connected"), { code: "not_live" });
      }
      this.providerSwitches.push({ agentId, provider: options.provider, text: options.text, messageId: options.messageId });
      if (script === "accept-detached") {
        const current = this.agents.find((item) => item.id === agentId) ?? sampleAgent({ id: agentId });
        return {
          accepted: true, deliveryStatus: null,
          agent: {
            ...current, provider: options.provider, status: "running", lastError: null, pendingPermissions: [],
            activeTurn: { turnId: `turn_${options.messageId}`, startedAt: new Date().toISOString() },
            updatedAt: new Date().toISOString(),
          },
        };
      }
      if (script === "unknown" || script === "unknown-landed" || script === "unknown-finished" || script === "unknown-idle" || script === "unknown-human" || script === "unknown-permission") {
        if (script === "unknown-landed" || script === "unknown-human" || script === "unknown-permission") this.applyProviderSwitch(agentId, options, "running");
        if (script === "unknown-finished" || script === "unknown-idle") this.applyProviderSwitch(agentId, options, "idle");
        if (script === "unknown-finished") this.submittedPrompts.push({ agentId, clientMessageId: options.messageId, turnId: `turn_${options.messageId}` });
        if (script === "unknown-human") {
          const admitted = this.submittedPrompts.at(-1);
          if (admitted?.agentId === agentId) admitted.clientMessageId = "human-turn";
        }
        if (script === "unknown-permission") {
          const live = this.agents.find((item) => item.id === agentId);
          if (live) live.pendingPermissions = [{ id: "perm_switch", name: "shell", kind: "exec", title: "需要人处理权限", description: null }];
        }
        throw Object.assign(new Error("Transport closed"), { outcome: "unknown" });
      }
      if (script === "reject" || script === "busy" || script === "permission") {
        const reason = script === "busy" ? "agent is busy" : script === "permission" ? "permission pending" : "switch rejected";
        const agent = this.agents.find((item) => item.id === agentId) ?? null;
        return { accepted: false, reason, agent: agent ? { ...agent } : null };
      }
      const agent = this.applyProviderSwitch(agentId, options, script === "accepted-idle" ? "idle" : "running");
      this.providerHandoff = { agentId, included: this.transcript.slice(-80), text: options.text };
      return { accepted: true, agent, deliveryStatus: null };
    } finally {
      this.onProviderSwitchFinished?.();
      this.onProviderSwitchFinished = null;
    }
  }

  private applyProviderSwitch(agentId: string, options: SwitchAgentProviderOptions, status: "running" | "idle"): NormalizedAgent {
    const current = this.agents.find((item) => item.id === agentId);
    const next: NormalizedAgent = {
      ...(current ?? sampleAgent({ id: agentId })),
      provider: options.provider,
      status,
      lastError: null,
      activeTurn: status === "running" ? { turnId: `turn_${options.messageId}`, startedAt: new Date().toISOString() } : null,
      updatedAt: new Date().toISOString(),
      ...(this.nextUsageScope ? { usageScopeKey: this.nextUsageScope } : {}),
    };
    if (current) Object.assign(current, next);
    else this.agents.push(next);
    if (status === "running") this.submittedPrompts.push({ agentId, clientMessageId: options.messageId, turnId: next.activeTurn?.turnId });
    return { ...next };
  }

  async listCatalog(): Promise<PaseoCatalog> {
    this.catalogCalls += 1;
    const scripted = this.catalogResults.shift();
    const result = scripted ?? this.catalog;
    const gate = this.catalogGates.shift() ?? null;
    if (gate) await gate;
    if (result instanceof Error) throw result;
    if (this.failCatalog) throw this.failCatalog;
    return structuredClone(result);
  }

  async listCatalogProjects(): Promise<CatalogProject[]> {
    this.catalogProjectCalls += 1;
    const scripted = this.catalogResults.shift();
    const result = scripted ?? this.catalog;
    const gate = this.catalogGates.shift() ?? null;
    if (gate) await gate;
    if (result instanceof Error) throw result;
    if (this.failCatalog) throw this.failCatalog;
    return structuredClone(completeCatalogProjects(result));
  }

  async ensureDefaultTaskDirectory(): Promise<string | null> {
    this.defaultTaskDirectoryCalls += 1;
    if (this.defaultTaskDirectoryResults.length > 0) return this.defaultTaskDirectoryResults.shift() ?? null;
    return this.defaultTaskDirectoryPath;
  }

  async getBranchSuggestions(options: { cwd: string; limit: number; query?: string; refMode?: string }): Promise<BranchSuggestions> {
    this.branchCalls.push(options);
    return this.branchSuggestions;
  }

  async listSchedules(): Promise<ScheduleRecordRaw[]> {
    if (this.failSchedules) throw this.failSchedules;
    return this.schedules.map((item) => cloneSchedule(item, false));
  }

  async inspectSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    return cloneSchedule(this.requireSchedule(scheduleId), true);
  }

  async scheduleLogs(scheduleId: string): Promise<ScheduleRunRaw[]> {
    return cloneSchedule(this.requireSchedule(scheduleId), true).runs ?? [];
  }

  async createSchedule(input: ScheduleCreateInput): Promise<ScheduleRecordRaw> {
    const now = new Date().toISOString();
    this.scheduleSeq += 1;
    const record: ScheduleRecordRaw = {
      id: `sch_${this.scheduleSeq}`,
      name: input.name?.trim() ? input.name.trim() : null,
      prompt: input.prompt,
      cadence: { ...input.cadence },
      target: input.target.type === "agent"
        ? { type: "agent", agentId: input.target.agentId }
        : { type: "new-agent", config: normalizeNewAgentConfig(input.target.config) },
      status: "active",
      createdAt: now,
      updatedAt: now,
      nextRunAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      lastRunAt: null,
      pausedAt: null,
      expiresAt: input.expiresAt ?? null,
      maxRuns: input.maxRuns ?? null,
      runs: [],
    };
    this.schedules.push(record);
    if (input.runOnCreate) this.appendRun(record);
    return cloneSchedule(record, false);
  }

  async updateSchedule(scheduleId: string, input: ScheduleUpdateInput): Promise<ScheduleRecordRaw> {
    if (this.failUpdate) throw this.failUpdate;
    const current = this.requireSchedule(scheduleId);
    if (input.name !== undefined) current.name = input.name?.trim() ? input.name.trim() : null;
    if (input.prompt !== undefined) current.prompt = input.prompt;
    if (input.cadence) current.cadence = { ...input.cadence };
    if (input.maxRuns !== undefined) current.maxRuns = input.maxRuns;
    if (input.expiresAt !== undefined) current.expiresAt = input.expiresAt;
    if (input.newAgentConfig && current.target.type === "new-agent") {
      const config = current.target.config;
      const provider = input.newAgentConfig.provider ?? config.provider;
      const model = input.newAgentConfig.model === undefined ? config.model : input.newAgentConfig.model;
      const split = splitProviderModel(provider, model);
      current.target = {
        type: "new-agent",
        config: {
          ...config,
          provider: split.provider,
          ...(split.model ? { model: split.model } : {}),
          ...(input.newAgentConfig.modeId !== undefined ? { modeId: input.newAgentConfig.modeId } : {}),
          ...(input.newAgentConfig.thinkingOptionId !== undefined ? { thinkingOptionId: input.newAgentConfig.thinkingOptionId } : {}),
          ...(input.newAgentConfig.archiveOnFinish !== undefined ? { archiveOnFinish: input.newAgentConfig.archiveOnFinish } : {}),
          ...(input.newAgentConfig.isolation !== undefined ? { isolation: input.newAgentConfig.isolation } : {}),
          ...(input.newAgentConfig.cwd !== undefined ? { cwd: input.newAgentConfig.cwd } : {}),
        },
      };
    }
    current.updatedAt = new Date().toISOString();
    return cloneSchedule(current, true);
  }

  async pauseSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    const current = this.requireSchedule(scheduleId);
    current.status = "paused";
    current.pausedAt = new Date().toISOString();
    current.updatedAt = current.pausedAt;
    return cloneSchedule(current, false);
  }

  async resumeSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    const current = this.requireSchedule(scheduleId);
    current.status = "active";
    current.pausedAt = null;
    current.updatedAt = new Date().toISOString();
    return cloneSchedule(current, false);
  }

  async runScheduleOnce(scheduleId: string): Promise<{ schedule: ScheduleRecordRaw; triggered: true; run: ScheduleRunRaw | null }> {
    const current = this.requireSchedule(scheduleId);
    const run = this.appendRun(current);
    return { schedule: cloneSchedule(current, true), triggered: true, run: { ...run } };
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    const index = this.schedules.findIndex((item) => item.id === scheduleId);
    if (index < 0) throw new Error("定时任务不存在。");
    this.schedules.splice(index, 1);
  }

  respondToPermission(): void {
    this.permissionCalls += 1;
    throw new Error("permission was auto-approved");
  }

  enableHumanPermissionTransport(
    handler?: (agentId: string, options: { requestId: string; response: ResolvedPermissionResponse }) => Promise<void> | void,
  ): void {
    registerHumanPermissionResponder(this, async (agentId, options) => {
      this.humanPermissionResponses.push({ agentId, requestId: options.requestId, response: options.response });
      if (handler) {
        await handler(agentId, options);
        return;
      }
      const agent = this.agents.find((item) => item.id === agentId);
      if (agent) {
        agent.pendingPermissions = agent.pendingPermissions.filter((item) => item.id !== options.requestId);
        this.emitAgents();
      }
    });
  }

  private requireSchedule(scheduleId: string): ScheduleRecordRaw {
    const found = this.schedules.find((item) => item.id === scheduleId);
    if (!found) throw new Error("定时任务不存在。");
    return found;
  }

  private appendRun(schedule: ScheduleRecordRaw): ScheduleRunRaw {
    const now = new Date().toISOString();
    const run: ScheduleRunRaw = {
      id: `srun_${schedule.id}_${(schedule.runs?.length ?? 0) + 1}`,
      scheduledFor: now,
      startedAt: now,
      endedAt: now,
      status: "succeeded",
      agentId: null,
      workspaceId: null,
      output: "ok",
      error: null,
    };
    schedule.runs = [...(schedule.runs ?? []), run];
    schedule.lastRunAt = now;
    schedule.updatedAt = now;
    if (schedule.maxRuns != null && schedule.runs.length >= schedule.maxRuns) schedule.status = "completed";
    return run;
  }
}

function cloneSchedule(schedule: ScheduleRecordRaw, withRuns: boolean): ScheduleRecordRaw {
  return {
    ...schedule,
    cadence: { ...schedule.cadence },
    target: schedule.target.type === "agent"
      ? { type: "agent", agentId: schedule.target.agentId }
      : { type: "new-agent", config: { ...schedule.target.config } },
    ...(withRuns ? { runs: (schedule.runs ?? []).map((run) => ({ ...run })) } : { runs: undefined }),
  };
}

export function sampleAgent(patch: Partial<NormalizedAgent> = {}): NormalizedAgent {
  return {
    id: "agent_1",
    title: "仓库里的 Claude",
    provider: "claude",
    model: "claude-sonnet",
    cwd: "/work/repo",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: null,
    updatedAt: "2026-11-22T00:00:00.000Z",
    background: false,
    workspaceId: "workspace_1",
    ...patch,
  };
}

export async function boot(options?: {
  demo?: boolean;
  session?: FakeSession;
  now?: () => Date;
  beforeShareWrite?: () => void | Promise<void>;
  sessionWatchRetryDelaysMs?: readonly number[];
}): Promise<OpenedFolio & { root: string; passphrase: string; session: FakeSession }> {
  const root = await mkdtemp(path.join(tmpdir(), options?.demo ? "folio-demo-" : "folio-desk-"));
  const dataDir = path.join(root, options?.demo ? "demo" : "desk");
  const session = options?.session ?? new FakeSession();
  const opened = openFolio(
    { DESK_DEMO: options?.demo ? "1" : "0", DESK_DATA_DIR: dataDir },
    {
      opener: () => session,
      waitTimeoutMs: 30,
      now: options?.now,
      beforeShareWrite: options?.beforeShareWrite,
      sessionWatchRetryDelaysMs: options?.sessionWatchRetryDelaysMs,
    },
  );
  const passphrase = options?.demo ? "demo-owner" : fixturePassphrase(opened.store);
  return { ...opened, root, passphrase, session };
}

// Business suites exercising password login opt into a protected fixture.
const FIXTURE_PASSPHRASE = "isolated Folio test passphrase";
// boot() hashes this on every call. Reuse one real scrypt result in-process;
// production hashSecret / verifySecret stay unchanged.
let fixturePassphraseHash: string | undefined;

export function fixturePassphrase(store: FolioStore): string {
  if (!store.settings.getSetting("owner_hash")) {
    fixturePassphraseHash ??= hashSecret(FIXTURE_PASSPHRASE);
    store.settings.setSetting("owner_hash", fixturePassphraseHash);
  }
  return FIXTURE_PASSPHRASE;
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

type FetchApp = { request: (input: string, init?: RequestInit) => Promise<Response> | Response };

export async function login(app: FetchApp, passphrase: string): Promise<{ cookie: string; csrf: string }> {
  const response = await app.request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ passphrase }),
  });
  const body = (await response.json()) as { csrf?: string; error?: { message: string } };
  if (!response.ok || !body.csrf) throw new Error(body.error?.message ?? "login failed");
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("missing cookie");
  return { cookie, csrf: body.csrf };
}

export function authed(auth: { cookie: string; csrf: string }, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  if (init.body && !headers.has("content-type") && !(typeof FormData !== "undefined" && init.body instanceof FormData)) {
    headers.set("content-type", "application/json");
  }
  return { ...init, headers };
}

export function catalogConnectionFor(store: FolioStore): string {
  const existing = store.connections.listConnections()[0];
  if (existing) return existing.id;
  const now = new Date().toISOString();
  const id = `con_catalog_${Math.random().toString(36).slice(2, 10)}`;
  store.connections.insertConnection({
    id,
    name: "目录夹具",
    url: "ws://127.0.0.1:9/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 0,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: null,
    endpoint_generation: 0,
    created_at: now,
    updated_at: now,
  });
  return id;
}

export function bindRunToken(store: FolioStore, stageRunId: string, actorName = "测试运行"): string {
  const run = store.runs.getStageRun(stageRunId);
  if (!run) throw new Error(`missing stage run ${stageRunId}`);
  const token = `folio_run_${randomBytes(24).toString("base64url")}`;
  store.auth.insertRunToken({
    id: newId("rtok"),
    stage_run_id: run.id,
    task_id: run.task_id,
    token_hash: hashToken(token),
    actor_name: actorName,
    created_at: new Date().toISOString(),
    revoked_at: null,
  });
  return token;
}

// Legacy fixture: §43 creates tasks without a snapshot, so tests that need a bound-but-idle
// task (migration flows, direct stage/run manipulation) bind the snapshot explicitly here,
// reproducing the pre-§43 create-time copy.
export function bindTaskSnapshot(store: FolioStore, taskId: string, templateId: string, now = new Date().toISOString()): void {
  store.transaction(() => store.workflow.bindTaskTemplate(taskId, templateId, now));
}

export const STAGE_FIRST_READ = 'First read this task\'s compact stage context from Folio (get_task_context, mode: "stage"), then follow its instructions to complete the current stage.';

export function expectedStartupPrompt(taskId: string, title: string): string {
  return `Task ID: ${taskId}\nTitle: ${title}\n\n${STAGE_FIRST_READ}`;
}

export function expectedReusePrompt(stageName: string, attempt: number, runId: string, inject: boolean): string {
  const header = `The task has re-entered "${stageName}" (attempt ${attempt}). Continue in this session and redo the stage using the latest task details and send-back feedback. Current run ID: ${runId}.`
    + (inject ? " When calling Folio tools, omit stageRunId to use the run bound to the current token. Do not pass the old FOLIO_STAGE_RUN_ID." : "");
  return `${header}\n\n${STAGE_FIRST_READ}`;
}

/** Supplies the stored `version` for legacy test PATCH bodies that do not test optimistic locking. */
export function withStoredVersion(store: FolioStore, method: string, target: string, body: unknown): unknown {
  if (method.toUpperCase() !== "PATCH" || !body || typeof body !== "object" || Array.isArray(body) || Object.hasOwn(body, "version")) {
    return body;
  }
  const templateMatch = /\/(?:api\/(?:agent\/v1\/)?)?templates\/([^/?#]+)$/.exec(target);
  if (templateMatch?.[1]) {
    return { ...body, version: store.templates.getWorkflowTemplate(templateMatch[1])?.version ?? 0 };
  }
  const projectMatch = /\/(?:api\/(?:agent\/v1\/)?)?projects\/([^/?#]+)$/.exec(target);
  if (projectMatch?.[1]) {
    return { ...body, version: store.tasks.getProject(projectMatch[1])?.version ?? 0 };
  }
  return body;
}

/** Supplies the stored `version` for legacy test MCP calls that do not test optimistic locking. */
export function withStoredMcpVersion(store: FolioStore, name: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.hasOwn(args, "version")) return args;
  const record = args as Record<string, unknown>;
  if (name === "update_template") {
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : typeof record.templateId === "string" ? record.templateId.trim() : "";
    return { ...record, version: (id ? store.templates.getWorkflowTemplate(id)?.version : undefined) ?? 0 };
  }
  if (name === "update_project") {
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : typeof record.projectId === "string" ? record.projectId.trim() : "";
    return { ...record, version: (id ? store.tasks.getProject(id)?.version : undefined) ?? 0 };
  }
  return args;
}

/** Supplies the stored `version` for legacy JSON-RPC `tools/call` params. */
export function withStoredRpcVersion(store: FolioStore, method: string, params: unknown): unknown {
  if (method !== "tools/call" || !params || typeof params !== "object" || Array.isArray(params)) return params;
  const record = params as Record<string, unknown>;
  if (typeof record.name !== "string") return params;
  return { ...record, arguments: withStoredMcpVersion(store, record.name, record.arguments) };
}

/** Creates or updates a resource pool through the real scheduling settings validator. */
export function upsertResourcePool(
  store: FolioStore,
  pool: {
    id?: string;
    name: string;
    scope: ResourcePoolScope;
    targetId?: string | null;
    capacity: number;
    release?: ResourcePoolRelease;
    partitionCapacities?: Array<{ projectId: string; capacity: number }>;
  },
  options?: { confirmRemovalIds?: string[]; now?: string },
): ResourcePoolDto {
  const current = readSchedulingSettings(store);
  const existing = pool.id
    ? current.resourcePools.find((item) => item.id === pool.id)
    : current.resourcePools.find((item) => item.scope === pool.scope && item.targetId === (pool.targetId ?? null) && item.name === pool.name);
  const draft = {
    ...(existing ? { id: existing.id } : {}),
    name: pool.name,
    scope: pool.scope,
    targetId: pool.targetId ?? null,
    capacity: pool.capacity,
    release: pool.release ?? (pool.scope === "host" ? "run" : "run"),
    ...(pool.partitionCapacities ? { partitionCapacities: pool.partitionCapacities } : {}),
  };
  const nextPools = existing
    ? current.resourcePools.map((item) => (item.id === existing.id ? draft : item))
    : [...current.resourcePools, draft];
  const saved = saveSchedulingSettings(store, {
    schedulingPolicy: current.schedulingPolicy,
    resourcePools: nextPools,
    version: current.version,
    ...(options?.confirmRemovalIds ? { confirmRemovalIds: options.confirmRemovalIds } : {}),
  }, options?.now ?? new Date().toISOString());
  const match = existing
    ? saved.resourcePools.find((item) => item.id === existing.id)
    : saved.resourcePools.find((item) => item.scope === pool.scope && item.targetId === (pool.targetId ?? null) && item.name === pool.name);
  if (!match) throw new Error(`failed to upsert resource pool ${pool.name}`);
  return match;
}

/** Configures (capacity > 0) or removes (capacity <= 0) an automatic project-scoped resource pool. */
export function setProjectConcurrencyPool(
  store: FolioStore,
  projectId: string,
  capacity: number,
  options?: { release?: ResourcePoolRelease; name?: string; now?: string },
): ResourcePoolDto | null {
  const current = readSchedulingSettings(store);
  const existing = current.resourcePools.find((item) => item.scope === "project" && item.targetId === projectId);
  if (capacity <= 0) {
    if (!existing) return null;
    saveSchedulingSettings(store, {
      schedulingPolicy: current.schedulingPolicy,
      resourcePools: current.resourcePools.filter((item) => item.id !== existing.id),
      version: current.version,
      confirmRemovalIds: [existing.id],
    }, options?.now ?? new Date().toISOString());
    return null;
  }
  const projectName = store.tasks.getProject(projectId)?.name ?? projectId;
  return upsertResourcePool(store, {
    ...(existing ? { id: existing.id } : {}),
    name: options?.name ?? existing?.name ?? `项目配额:${projectName}`,
    scope: "project",
    targetId: projectId,
    capacity,
    release: options?.release ?? existing?.release ?? "run",
  }, { now: options?.now });
}

/** Counts open tasks in a project currently holding run-phase admission under the unified engine. */
export function activeRunningTaskCount(store: FolioStore, projectId: string, excludeTaskId?: string): number {
  const snapshot = computeUsageSnapshot(store);
  let count = 0;
  for (const entry of snapshot.entries) {
    if (entry.project_id !== projectId) continue;
    if (excludeTaskId && entry.task_id === excludeTaskId) continue;
    if (snapshot.holdingsByTaskId.get(entry.task_id)?.holdRun) count += 1;
  }
  return count;
}
