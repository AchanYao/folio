import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

export interface ParsedColumn {
  name: string;
  definition: string;
}

export interface ParsedCreateTable {
  columns: ParsedColumn[];
  constraints: string[];
  options: string;
}

export interface TableIndexRow {
  name: string;
  sql: string;
}

export interface SchemaObjectRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

export interface SchemaContractSnapshot {
  unexpectedTypes: string[];
  tables: Array<{ name: string; sql: string; contract: string; parsedColumns: string[]; pragmaColumns: string[] }>;
  allText: string;
  foreignKeyViolations: unknown[];
}

const TABLE_CONSTRAINT_RE =
  /^(?:CONSTRAINT\s+(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\S+)\s+)?(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/i;

export function byCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Strips SQLite comments (`-- ...` and `/* ... *\/`) and collapses whitespace outside
 * string literals and quoted identifiers (`'...'`, `"..."`, `` `...` ``, `[...]`).
 */
export function normalizeSqliteSql(sql: string): string {
  const tokens: string[] = [];
  let i = 0;
  let lastWasSpace = true;

  const pushSpace = () => {
    if (!lastWasSpace && tokens.length > 0) {
      tokens.push(" ");
      lastWasSpace = true;
    }
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      pushSpace();
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = i < sql.length ? i + 2 : i;
      pushSpace();
      continue;
    }
    // Single, double, or backtick quoted segment with doubled-quote escaping
    if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(sql.slice(start, i));
      lastWasSpace = false;
      continue;
    }
    // Bracket-quoted identifier
    if (ch === "[") {
      const start = i;
      i += 1;
      while (i < sql.length && sql[i] !== "]") i += 1;
      if (i < sql.length) i += 1;
      tokens.push(sql.slice(start, i));
      lastWasSpace = false;
      continue;
    }
    // Whitespace
    if (/\s/.test(ch)) {
      pushSpace();
      i += 1;
      continue;
    }
    // Tighten spaces around "(" and before ")" / ","
    if (ch === "(") {
      tokens.push("(");
      i += 1;
      while (i < sql.length && /\s/.test(sql[i]!)) i += 1;
      lastWasSpace = true;
      continue;
    }
    if (ch === ")" || ch === ",") {
      if (tokens[tokens.length - 1] === " ") tokens.pop();
      tokens.push(ch);
      lastWasSpace = false;
      i += 1;
      continue;
    }
    tokens.push(ch);
    lastWasSpace = false;
    i += 1;
  }

  return tokens.join("").trim();
}

function advanceQuoted(sql: string, start: number): number {
  const quote = sql[start]!;
  if (quote === "[") {
    let i = start + 1;
    while (i < sql.length && sql[i] !== "]") i += 1;
    return i < sql.length ? i + 1 : i;
  }
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return i;
}

function findMatchingParen(sql: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      i = advanceQuoted(sql, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error(`Unbalanced parentheses in CREATE TABLE DDL: ${sql}`);
}

function splitTopLevelItems(body: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      i = advanceQuoted(body, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      const part = body.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
    i += 1;
  }
  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function extractColumnName(definition: string): string {
  const first = definition[0];
  if (first === '"' || first === "`") {
    const end = advanceQuoted(definition, 0);
    return definition.slice(1, end - 1).replaceAll(first + first, first);
  }
  if (first === "[") {
    const end = advanceQuoted(definition, 0);
    return definition.slice(1, end - 1);
  }
  const match = /^([^\s(]+)/.exec(definition);
  if (!match) throw new Error(`Cannot parse column name from definition: ${definition}`);
  return match[1]!;
}

function isTableConstraint(definition: string): boolean {
  const first = definition[0];
  if (first === '"' || first === "`" || first === "[") return false;
  return TABLE_CONSTRAINT_RE.test(definition);
}

/** Parses a SQLite CREATE TABLE DDL statement into sorted columns, table constraints, and options. */
export function parseCreateTableDdl(rawSql: string): ParsedCreateTable {
  const normalized = normalizeSqliteSql(rawSql);
  const openParen = normalized.indexOf("(");
  if (openParen === -1) {
    throw new Error(`CREATE TABLE DDL missing opening parenthesis: ${rawSql}`);
  }
  const closeParen = findMatchingParen(normalized, openParen);
  const body = normalized.slice(openParen + 1, closeParen);
  const options = normalized
    .slice(closeParen + 1)
    .replace(/;+$/, "")
    .trim();

  const columns: ParsedColumn[] = [];
  const constraints: string[] = [];

  for (const item of splitTopLevelItems(body)) {
    if (isTableConstraint(item)) {
      constraints.push(item);
    } else {
      columns.push({ name: extractColumnName(item), definition: item });
    }
  }

  columns.sort((a, b) => byCodePoint(a.name, b.name));
  constraints.sort(byCodePoint);

  return { columns, constraints, options };
}

/** Renders a deterministic per-table schema contract text file. */
export function formatTableContract(
  tableName: string,
  createTableSql: string,
  indexes: readonly TableIndexRow[],
): string {
  const parsed = parseCreateTableDdl(createTableSql);
  const header = parsed.options ? `table ${tableName} ${parsed.options}` : `table ${tableName}`;
  const sections: string[] = [header, "", "[columns]", ...parsed.columns.map((col) => col.definition)];

  if (parsed.constraints.length > 0) {
    sections.push("", "[constraints]", ...parsed.constraints);
  }

  const sortedIndexes = [...indexes].sort((a, b) => byCodePoint(a.name, b.name));
  if (sortedIndexes.length > 0) {
    sections.push("", "[indexes]", ...sortedIndexes.map((idx) => normalizeSqliteSql(idx.sql)));
  }

  return `${sections.join("\n")}\n`;
}

/**
 * Lists non-internal SQLite objects using `GLOB 'sqlite_*'` (literal underscore)
 * so user objects like `sqliteProbe`, `sqliteIndex`, `sqliteView`, or `sqliteTrigger`
 * are never accidentally filtered out.
 */
export function listUserSchemaObjects(db: Database.Database): SchemaObjectRow[] {
  return db
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_master
       WHERE name NOT GLOB 'sqlite_*'
       ORDER BY type ASC, name ASC`,
    )
    .all() as SchemaObjectRow[];
}

export function listUserIndexesForTable(db: Database.Database, tableName: string): TableIndexRow[] {
  return db
    .prepare(
      `SELECT name, sql
       FROM sqlite_master
       WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
       ORDER BY name ASC`,
    )
    .all(tableName) as TableIndexRow[];
}

export function collectSchemaContractSnapshot(db: Database.Database): SchemaContractSnapshot {
  const objects = listUserSchemaObjects(db);
  const unexpectedTypes = objects
    .filter((row) => row.type === "view" || row.type === "trigger")
    .map((row) => `${row.type}:${row.name}`)
    .sort(byCodePoint);

  const tables = objects
    .filter((row): row is { type: "table"; name: string; tbl_name: string; sql: string } => row.type === "table" && row.sql !== null)
    .sort((a, b) => byCodePoint(a.name, b.name));

  const indexesByTable = new Map<string, TableIndexRow[]>();
  for (const row of objects) {
    if (row.type !== "index" || row.sql === null) continue;
    const list = indexesByTable.get(row.tbl_name) ?? [];
    list.push({ name: row.name, sql: row.sql });
    indexesByTable.set(row.tbl_name, list);
  }

  const formattedTables = tables.map((table) => {
    const parsed = parseCreateTableDdl(table.sql);
    const pragmaColumns = (db.prepare(`PRAGMA table_info("${table.name.replaceAll('"', '""')}")`).all() as Array<{ name: string }>)
      .map((col) => col.name)
      .sort(byCodePoint);
    return {
      name: table.name,
      sql: table.sql,
      contract: formatTableContract(table.name, table.sql, indexesByTable.get(table.name) ?? []),
      parsedColumns: parsed.columns.map((col) => col.name),
      pragmaColumns,
    };
  });

  return {
    unexpectedTypes,
    tables: formattedTables,
    allText: formattedTables.map((table) => table.contract).join("\n"),
    foreignKeyViolations: db.pragma("foreign_key_check") as unknown[],
  };
}

/** Strict verification helper used by contract negative tests and merge drills. */
export function assertSchemaContractsMatch(db: Database.Database, contractDir: string): void {
  const snapshot = collectSchemaContractSnapshot(db);
  if (snapshot.unexpectedTypes.length > 0) {
    throw new Error(`Unexpected views or triggers in database: ${snapshot.unexpectedTypes.join(", ")}`);
  }
  if (snapshot.foreignKeyViolations.length > 0) {
    throw new Error(`foreign_key_check failed: ${JSON.stringify(snapshot.foreignKeyViolations)}`);
  }
  const entries = readdirSync(contractDir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
  const unexpectedEntries = entries
    .filter((entry) => !entry.isFile() || !entry.name.endsWith(".txt"))
    .map((entry) => entry.name);
  if (unexpectedEntries.length > 0) {
    throw new Error(`Unexpected non-.txt entries in contract dir: ${unexpectedEntries.join(", ")}`);
  }
  const contractTables = entries.map((entry) => entry.name.slice(0, -4)).sort(byCodePoint);
  const actualTables = snapshot.tables.map((t) => t.name);
  if (JSON.stringify(contractTables) !== JSON.stringify(actualTables)) {
    throw new Error(
      `Contract files do not match database tables.\nContracts: ${contractTables.join(", ")}\nActual: ${actualTables.join(", ")}`,
    );
  }
  for (const table of snapshot.tables) {
    if (JSON.stringify(table.parsedColumns) !== JSON.stringify(table.pragmaColumns)) {
      throw new Error(`Column mismatch on table "${table.name}".`);
    }
    const expected = readFileSync(path.join(contractDir, `${table.name}.txt`), "utf8");
    if (table.contract !== expected) {
      throw new Error(`Schema contract drift on table "${table.name}".`);
    }
  }
}
