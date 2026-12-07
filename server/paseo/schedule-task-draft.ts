import { truncateUtf16 } from "../domain/task-history.js";

export const SCHEDULE_IMPORT_DESCRIPTION_MAX = 20_000;
export const SCHEDULE_IMPORT_TITLE_MAX = 160;
const FIELD_MAX = 500;

export type ScheduleImportSource = {
  connectionId: string;
  connectionName: string;
  scheduleId: string;
  scheduleName: string | null;
  prompt: string;
  runId: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  agentId: string | null;
  workspaceId: string | null;
  output: string;
};

export type ScheduleImportTruncation = {
  truncated: boolean;
  originalOutputLength: number;
  savedOutputLength: number;
  maxDescriptionLength: number;
};

export type ScheduleImportDraft = {
  title: string;
  description: string;
  truncation: ScheduleImportTruncation;
};

export function scheduleImportExternalRef(connectionId: string, scheduleId: string, runId: string): string {
  return `paseo-schedule:${encodeURIComponent(connectionId)}/${encodeURIComponent(scheduleId)}/${encodeURIComponent(runId)}`;
}

export function assembleScheduleImportDraft(source: ScheduleImportSource): ScheduleImportDraft {
  // SQLite stores text as UTF-8 and replaces an unpaired surrogate with U+FFFD.
  // The preview token is signed before insert, so the draft must already be that stored form.
  const stored = storableSource(source);
  const scheduleName = stored.scheduleName?.trim() ? stored.scheduleName.trim() : "未命名";
  const header = [
    "来源快照",
    `宿主机：${bound(stored.connectionName)}（${stored.connectionId}）`,
    `定时任务：${bound(scheduleName)}（${stored.scheduleId}）`,
    `摘要：${bound(stored.prompt)}`,
    `运行：${stored.runId}`,
    `触发：${bound(stored.scheduledFor)}`,
    `开始：${bound(stored.startedAt)}`,
    `结束：${bound(stored.endedAt?.trim() ? stored.endedAt : "未结束")}`,
    `Agent：${bound(stored.agentId?.trim() ? stored.agentId : "无")}`,
    `Workspace：${bound(stored.workspaceId?.trim() ? stored.workspaceId : "无")}`,
  ].join("\n");
  const prefix = `${header}\n\n输出\n`;
  const output = stored.output;
  const originalOutputLength = output.length;
  if (prefix.length + output.length <= SCHEDULE_IMPORT_DESCRIPTION_MAX) {
    return {
      title: defaultTitle(scheduleName, stored.scheduleId),
      description: prefix + output,
      truncation: {
        truncated: false,
        originalOutputLength,
        savedOutputLength: originalOutputLength,
        maxDescriptionLength: SCHEDULE_IMPORT_DESCRIPTION_MAX,
      },
    };
  }
  const noteFor = (saved: number) => `\n\n[已截断] 原脱敏输出 ${originalOutputLength} 个字符，保留 ${saved} 个字符。`;
  let low = 0;
  let high = output.length;
  let saved = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const body = truncateUtf16(output, mid);
    const note = noteFor(body.length);
    if (prefix.length + body.length + note.length <= SCHEDULE_IMPORT_DESCRIPTION_MAX) {
      saved = body.length;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const body = truncateUtf16(output, saved);
  const description = prefix + body + noteFor(body.length);
  return {
    title: defaultTitle(scheduleName, stored.scheduleId),
    description,
    truncation: {
      truncated: true,
      originalOutputLength,
      savedOutputLength: body.length,
      maxDescriptionLength: SCHEDULE_IMPORT_DESCRIPTION_MAX,
    },
  };
}

function defaultTitle(scheduleName: string, scheduleId: string): string {
  const title = truncateUtf16(`定时运行待办：${scheduleName.trim() || scheduleId}`, SCHEDULE_IMPORT_TITLE_MAX).trim();
  return title || "定时运行待办";
}

function storableSource(source: ScheduleImportSource): ScheduleImportSource {
  return {
    connectionId: storableText(source.connectionId),
    connectionName: storableText(source.connectionName),
    scheduleId: storableText(source.scheduleId),
    scheduleName: source.scheduleName == null ? null : storableText(source.scheduleName),
    prompt: storableText(source.prompt),
    runId: storableText(source.runId),
    scheduledFor: storableText(source.scheduledFor),
    startedAt: storableText(source.startedAt),
    endedAt: source.endedAt == null ? null : storableText(source.endedAt),
    agentId: source.agentId == null ? null : storableText(source.agentId),
    workspaceId: source.workspaceId == null ? null : storableText(source.workspaceId),
    output: storableText(source.output),
  };
}

function storableText(value: string): string {
  let out = "";
  for (const char of value) {
    const unit = char.charCodeAt(0);
    out += char.length === 1 && unit >= 0xD800 && unit <= 0xDFFF ? "\uFFFD" : char;
  }
  return out;
}

function bound(value: string): string {
  if (value.length <= FIELD_MAX) return value;
  return `${truncateUtf16(value, FIELD_MAX - 1)}…`;
}
