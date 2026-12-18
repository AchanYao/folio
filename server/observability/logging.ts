export type SqlOp = "select" | "insert" | "update" | "delete" | "pragma" | "other";

export type SqlMeta = { op: SqlOp; sqlSummary: string };

const SQL_SUMMARY_LIMIT = 200;

function sqlKeywordOp(word: string): SqlOp {
  switch (word) {
    case "select":
      return "select";
    case "insert":
    case "replace":
      return "insert";
    case "update":
      return "update";
    case "delete":
      return "delete";
    case "pragma":
      return "pragma";
    default:
      return "other";
  }
}

/** Fold literals and placeholder names; never inspect bound parameter values. */
export function normalizeSql(sql: string): SqlMeta {
  const stripped = sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\r\n]*/g, " ");
  const trimmed = stripped.trim();
  const firstWord = trimmed.match(/^[A-Za-z]+/)?.[0]?.toLowerCase() ?? "";
  let op = sqlKeywordOp(firstWord);
  if (firstWord === "with") {
    const inner = trimmed.match(/\b(select|insert|replace|update|delete)\b/i)?.[1]?.toLowerCase() ?? "";
    op = sqlKeywordOp(inner);
  }
  let summary = trimmed
    .replace(/'(?:[^']|'')*'/g, "'?'")
    .replace(/(?<![\w.$])(?:\d+(?:\.\d*)?|\.\d+)(?![\w.])/g, "?")
    .replace(/[:@$][A-Za-z_][A-Za-z0-9_]*/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  if (summary.length > SQL_SUMMARY_LIMIT) summary = `${summary.slice(0, SQL_SUMMARY_LIMIT - 1)}…`;
  return { op, sqlSummary: summary };
}

export function writeStructuredLog(level: "warn" | "error", payload: Record<string, unknown>): void {
  const line = JSON.stringify(payload);
  if (level === "error") console.error(line);
  else console.warn(line);
}

export function roundDurationMs(durationMs: number): number {
  return Math.round(durationMs * 1000) / 1000;
}