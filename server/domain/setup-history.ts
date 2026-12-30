import { catalogRootKey } from "@shared/catalog-root.js";
import { renderError } from "@shared/errors.js";
import type { FolioStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import type { ConnectionRow } from "../store/connections.js";
import { HttpError, httpError } from "../errors.js";
import { requiredText } from "../http/validate.js";
import type { HistoryAgentRecord, SetupHistoryPaseoPort } from "./ports/paseo.js";
import { redactSensitiveText, withLiteralRedactionValues } from "../redact.js";
import { hostAllowed, parseSetupScope, type SetupHistoryScope } from "./setup-scope.js";

const SESSION_LIMIT = 200;
const DAY_MS = 86_400_000;

type SessionMeta = {
  connectionId: string;
  connectionName: string;
  agentId: string;
  projectName: string | null;
  projectRootPath: string | null;
  cwd: string;
  title: string;
  provider: string;
  model: string | null;
  status: string;
  updatedAt: string;
  archivedAt: string | null;
  background: boolean;
  isFolioTask: boolean;
};

type KeptSession = SessionMeta & { ageMs: number };

export async function listSetupHistory(
  store: FolioStore,
  bridge: SetupHistoryPaseoPort,
  taskId: string,
  knownSecrets: readonly string[],
  now = Date.now(),
) {
  const task = requireTask(store, taskId);
  const scope = parseSetupScope(task.description);
  if (!scope.allowHistory) throw historyDisabled();
  const secrets = secretList(bridge, knownSecrets);
  const hosts = await Promise.all(store.connections.listPaseoConnections().map((connection) => readHost(bridge, connection, scope, task.id, secrets, now)));
  const kept = hosts.flatMap((host) => host.sessions);
  kept.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const sessions = kept.slice(0, SESSION_LIMIT).map(publicSession);
  return {
    effectiveScope: scope,
    windowStart: scope.days === null ? null : new Date(now - scope.days * DAY_MS).toISOString(),
    hosts: hosts.map(({ sessions: _sessions, ...host }) => host),
    summary: summarize(kept),
    sessions,
    sessionsTruncated: kept.length > sessions.length,
    excludedCount: hosts.reduce((total, host) => total + host.excludedCount, 0),
  };
}

export async function readSetupHistorySession(
  store: FolioStore,
  bridge: SetupHistoryPaseoPort,
  taskId: string,
  body: Record<string, unknown>,
  knownSecrets: readonly string[],
  now = Date.now(),
) {
  const task = requireTask(store, taskId);
  const scope = parseSetupScope(task.description);
  if (!scope.allowHistory) throw historyDisabled();
  if (!scope.allowBodies) {
    throw httpError(403, "setup_history_body_disabled", "setup.history_bodies_disabled");
  }
  const connectionId = requiredText(body.connectionId, "宿主机", { english: true });
  const agentId = requiredText(body.agentId, "会话", { english: true });
  const connection = store.connections.getConnection(connectionId);
  if (!connection) throw httpError(404, "not_found", "connection.not_found");
  if (connection.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  if (!hostAllowed(scope, connection)) {
    throw httpError(403, "setup_history_out_of_scope", "setup.history_host_out_of_scope");
  }
  const listed = await bridge.readSetupHistory(connection.id);
  if (listed.status !== "ok") {
    const detail = listed.error ?? renderError("setup.history_failed", "zh");
    throw new HttpError(502, "setup_history_unavailable", detail, undefined, "History could not be read.");
  }
  const found = listed.agents.find((item) => item.agent.id === agentId);
  if (!found) throw httpError(404, "not_found", "setup.history_session_out_of_scope");
  const secrets = secretList(bridge, knownSecrets);
  assertReadable(found, connection, scope, task.id, secrets, now);
  let excerpt;
  try {
    excerpt = await bridge.readSetupHistoryExcerpt(connection.id, agentId);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : "";
    if (code === "not_found") throw httpError(404, "not_found", "setup.session_not_found");
    const message = error instanceof Error
      ? redactSensitiveText(error.message, secrets)
      : renderError("setup.history_excerpt_failed", "zh");
    throw new HttpError(502, "setup_history_unavailable", message, undefined, "The session could not be read.");
  }
  return {
    session: publicSession(toKept(found, connection, secrets, now)),
    entries: excerpt.entries.map((entry) => ({ ...entry, text: redactSensitiveText(entry.text, secrets) })),
    truncated: excerpt.truncated,
  };
}

async function readHost(
  bridge: SetupHistoryPaseoPort,
  connection: ConnectionRow,
  scope: SetupHistoryScope,
  taskId: string,
  secrets: string[],
  now: number,
) {
  if (!hostAllowed(scope, connection)) {
    return blankHost(connection, "skipped", null, []);
  }
  const read = await bridge.readSetupHistory(connection.id);
  if (read.status !== "ok") return blankHost(connection, read.status, read.error, []);
  const sessions: KeptSession[] = [];
  let excludedCount = 0;
  for (const record of read.agents) {
    if (!insideWindow(record.agent.updatedAt, scope.days, now)) continue;
    if (isOwnTask(record, taskId)) continue;
    const session = toKept(record, connection, secrets, now);
    if (isExcluded(session, scope.excludes)) {
      excludedCount += 1;
      continue;
    }
    sessions.push(session);
  }
  const projects = uniqueProjects(sessions);
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    status: "ok" as const,
    projects,
    scannedCount: read.agents.length,
    excludedCount,
    truncated: read.truncated,
    error: null,
    sessions,
  };
}

function blankHost(connection: ConnectionRow, status: "skipped" | "unreachable" | "error", error: string | null, sessions: KeptSession[]) {
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    status,
    projects: [],
    scannedCount: 0,
    excludedCount: 0,
    truncated: false,
    error,
    sessions,
  };
}

function assertReadable(record: HistoryAgentRecord, connection: ConnectionRow, scope: SetupHistoryScope, taskId: string, secrets: string[], now: number): void {
  if (isOwnTask(record, taskId)) {
    throw httpError(403, "setup_history_excluded", "setup.history_own_session");
  }
  if (!insideWindow(record.agent.updatedAt, scope.days, now)) {
    throw httpError(403, "setup_history_out_of_scope", "setup.history_time_out_of_scope");
  }
  if (isExcluded(toKept(record, connection, secrets, now), scope.excludes)) {
    throw httpError(403, "setup_history_excluded", "setup.history_excluded");
  }
}

function toKept(record: HistoryAgentRecord, connection: ConnectionRow, secrets: string[], now: number): KeptSession {
  const projectName = record.project?.projectName?.trim() || null;
  const projectRootPath = record.project?.rootPath?.trim() || null;
  const updatedAt = record.agent.updatedAt;
  const parsed = Date.parse(updatedAt);
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    agentId: record.agent.id,
    projectName,
    projectRootPath,
    cwd: record.agent.cwd,
    title: redactSensitiveText(record.agent.title ?? "", secrets),
    provider: record.agent.provider,
    model: record.agent.model,
    status: record.agent.status,
    updatedAt,
    archivedAt: record.agent.archivedAt,
    background: record.agent.background,
    isFolioTask: Boolean(record.agent.labels?.["folio.task_id"]),
    ageMs: Number.isFinite(parsed) ? Math.max(0, now - parsed) : Number.POSITIVE_INFINITY,
  };
}

function publicSession(session: KeptSession): SessionMeta {
  return {
    connectionId: session.connectionId,
    connectionName: session.connectionName,
    agentId: session.agentId,
    projectName: session.projectName,
    projectRootPath: session.projectRootPath,
    cwd: session.cwd,
    title: session.title,
    provider: session.provider,
    model: session.model,
    status: session.status,
    updatedAt: session.updatedAt,
    archivedAt: session.archivedAt,
    background: session.background,
    isFolioTask: session.isFolioTask,
  };
}

function summarize(sessions: KeptSession[]) {
  const projects = new Map<string, { name: string | null; rootPath: string | null; count: number }>();
  const providers: Record<string, number> = {};
  const timeBuckets = { "1d": 0, "7d": 0, "30d": 0, older: 0 };
  let folioCount = 0;
  let otherCount = 0;
  for (const session of sessions) {
    const key = `${session.projectName ?? ""}\u0000${session.projectRootPath ?? session.cwd}`;
    const current = projects.get(key) ?? { name: session.projectName, rootPath: session.projectRootPath, count: 0 };
    current.count += 1;
    projects.set(key, current);
    providers[session.provider] = (providers[session.provider] ?? 0) + 1;
    if (session.ageMs <= DAY_MS) timeBuckets["1d"] += 1;
    else if (session.ageMs <= 7 * DAY_MS) timeBuckets["7d"] += 1;
    else if (session.ageMs <= 30 * DAY_MS) timeBuckets["30d"] += 1;
    else timeBuckets.older += 1;
    if (session.isFolioTask) folioCount += 1;
    else otherCount += 1;
  }
  return {
    total: sessions.length,
    folioCount,
    otherCount,
    projects: [...projects.values()].sort((left, right) => right.count - left.count),
    providers: Object.entries(providers).map(([provider, count]) => ({ provider, count })).sort((left, right) => right.count - left.count),
    timeBuckets,
  };
}

function uniqueProjects(sessions: KeptSession[]): Array<{ name: string | null; rootPath: string | null }> {
  const seen: Record<string, true> = {};
  const projects: Array<{ name: string | null; rootPath: string | null }> = [];
  for (const session of sessions) {
    if (!session.projectName && !session.projectRootPath) continue;
    const key = `${session.projectName ?? ""}\u0000${session.projectRootPath ?? ""}`;
    if (seen[key]) continue;
    seen[key] = true;
    projects.push({ name: session.projectName, rootPath: session.projectRootPath });
  }
  return projects;
}

function isOwnTask(record: HistoryAgentRecord, taskId: string): boolean {
  return record.agent.labels?.["folio.task_id"] === taskId;
}

function isExcluded(session: { projectName: string | null; projectRootPath: string | null; cwd: string }, rules: string[]): boolean {
  const name = session.projectName?.trim().toLowerCase() ?? "";
  const roots = [session.projectRootPath, session.cwd].flatMap((value) => {
    const key = value ? catalogRootKey(value) : "";
    return key ? [key] : [];
  });
  return rules.some((rule) => {
    if (name && rule.trim().toLowerCase() === name) return true;
    const prefix = catalogRootKey(rule);
    if (!prefix) return false;
    return roots.some((root) => root === prefix || root.startsWith(`${prefix}/`));
  });
}

function insideWindow(updatedAt: string, days: number | null, now: number): boolean {
  if (days === null) return true;
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return false;
  return at >= now - days * DAY_MS;
}

function historyDisabled(): HttpError {
  return httpError(403, "setup_history_disabled", "setup.history_disabled");
}

function requireTask(store: FolioStore, taskId: string): TaskRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

function secretList(bridge: SetupHistoryPaseoPort, extra: readonly string[]): string[] {
  return withLiteralRedactionValues(bridge.knownSecrets(), extra);
}

