const TASK_ID_PREFIX_RE = /^tsk_/i;
const TASK_ID_PREFIX_TAIL_RE = /^tsk_.+/i;
const TASK_ID_BARE_FRAGMENT_RE = /^[A-Za-z0-9_-]{6,}$/;

export type TaskIdQuery = {
  q: string;
  isPrefix: boolean;
  hasPrefixTail: boolean;
  isBareFragment: boolean;
};

export function parseTaskIdQuery(raw: string): TaskIdQuery | null {
  const q = raw.trim();
  if (!q) return null;
  const isPrefix = TASK_ID_PREFIX_RE.test(q);
  return {
    q,
    isPrefix,
    hasPrefixTail: TASK_ID_PREFIX_TAIL_RE.test(q),
    isBareFragment: !isPrefix && TASK_ID_BARE_FRAGMENT_RE.test(q),
  };
}

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Ranks how closely a task ID matches a parsed query:
 * 0 = exact case-sensitive ID
 * 1 = exact case-insensitive ID
 * 2 = exact bare suffix (tsk_<q>)
 * 3 = tsk_<tail> prefix or bare >=6-char suffix fragment
 * 4 = bare "tsk_" prefix (matches without forcing ahead of text hits)
 * Returns null when the task ID does not match the query.
 */
export function matchTaskIdRank(taskId: string, parsed: TaskIdQuery): number | null {
  if (taskId === parsed.q) return 0;
  const idLower = taskId.toLowerCase();
  const qLower = parsed.q.toLowerCase();
  if (idLower === qLower) return 1;
  if (!parsed.isPrefix && idLower === `tsk_${qLower}`) return 2;
  if (parsed.isPrefix && idLower.startsWith(qLower)) return parsed.hasPrefixTail ? 3 : 4;
  if (parsed.isBareFragment && idLower.startsWith("tsk_") && idLower.slice(4).includes(qLower)) return 3;
  return null;
}
