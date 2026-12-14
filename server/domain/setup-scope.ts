export type SetupHistoryScope = {
  allowHistory: boolean;
  allowBodies: boolean;
  hosts: "all" | string[];
  /** Null means no time limit. Missing or unreadable values stay at the 30-day default. */
  days: number | null;
  excludes: string[];
};

const DENY: Record<string, true> = { "否": true, "关闭": true, "不允许": true, no: true, false: true, off: true, deny: true };
const ALLOW: Record<string, true> = { "是": true, "开启": true, "允许": true, yes: true, true: true, on: true, allow: true };

const HISTORY_KEYS = ["允许读取历史会话", "allow reading history"];
const BODY_KEYS = ["读取会话正文", "read session bodies"];
const HOST_KEYS = ["宿主机", "hosts"];
const TIME_KEYS = ["时间范围", "time range"];
const EXCLUDE_KEYS = ["排除项目或目录", "exclude projects or paths"];

export function defaultSetupScope(): SetupHistoryScope {
  return { allowHistory: true, allowBodies: false, hosts: "all", days: 30, excludes: [] };
}

/** Read the editable scope block. Unknown lines keep the fail-closed defaults. */
export function parseSetupScope(description: string): SetupHistoryScope {
  const scope = defaultSetupScope();
  let sawHistory = false;
  let sawBodies = false;
  let sawTime = false;
  for (const line of description.split(/\r?\n/)) {
    const field = splitField(line);
    if (!field) continue;
    if (matches(field.key, HISTORY_KEYS)) {
      scope.allowHistory = flag(field.value, true);
      sawHistory = true;
    } else if (matches(field.key, BODY_KEYS)) {
      scope.allowBodies = flag(field.value, false);
      sawBodies = true;
    } else if (matches(field.key, HOST_KEYS)) {
      scope.hosts = hostScope(field.value);
    } else if (matches(field.key, TIME_KEYS)) {
      scope.days = daysOf(field.value);
      sawTime = true;
    } else if (matches(field.key, EXCLUDE_KEYS)) {
      scope.excludes = listValues(field.value);
    }
  }
  if (!sawHistory) scope.allowHistory = true;
  if (!sawBodies) scope.allowBodies = false;
  if (!sawTime) scope.days = 30;
  return scope;
}

export function hostAllowed(scope: SetupHistoryScope, connection: { id: string; name: string }): boolean {
  if (scope.hosts === "all") return true;
  const wanted = new Set(scope.hosts.map((item) => item.toLowerCase()));
  return wanted.has(connection.id.toLowerCase()) || wanted.has(connection.name.trim().toLowerCase());
}

function splitField(line: string): { key: string; value: string } | null {
  const trimmed = line.trim().replace(/^[-*]\s*/, "");
  const index = trimmed.search(/[:：]/);
  if (index <= 0) return null;
  return {
    key: trimmed.slice(0, index).trim().toLowerCase(),
    value: stripNotes(trimmed.slice(index + 1)),
  };
}

function matches(key: string, names: readonly string[]): boolean {
  return names.some((name) => key === name);
}

function stripNotes(value: string): string {
  return value.replace(/[（(][^）)]*[）)]/g, " ").replace(/\s+/g, " ").trim();
}

function flag(value: string, fallback: boolean): boolean {
  const token = value.trim().toLowerCase();
  const head = token.split(/\s+/)[0] ?? "";
  if (DENY[token] || DENY[head]) return false;
  if (ALLOW[token] || ALLOW[head]) return true;
  return fallback;
}

function hostScope(value: string): "all" | string[] {
  const token = value.trim().toLowerCase();
  if (!token || token === "全部" || token === "全部已连接宿主机" || token === "all" || token === "all connected hosts") return "all";
  const items = listValues(value);
  return items.length > 0 ? items : "all";
}

function daysOf(value: string): number | null {
  const token = value.trim().toLowerCase();
  if (!token) return 30;
  if (token === "全部" || token === "all" || token.startsWith("all ")) return null;
  const match = token.match(/(\d+)\s*(天|日|d|day|days|周|weeks|week|个月|月|months|month)?/i);
  if (!match) return 30;
  const count = Number(match[1]);
  if (!Number.isFinite(count) || count < 0) return 30;
  const unit = match[2] ?? "天";
  if (unit.startsWith("周") || unit.startsWith("week")) return count * 7;
  if (unit.startsWith("月") || unit.startsWith("month")) return count * 30;
  return count;
}

function listValues(value: string): string[] {
  const cleaned = value.trim();
  if (!cleaned || /^(无|none|n\/a|-)$/i.test(cleaned)) return [];
  return cleaned.split(/[,，、;；]/).map((item) => item.trim()).filter(Boolean);
}
