import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { cleanup } from "./helpers.js";

const opened: Array<{ root: string; close: () => void }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    item.close();
    await cleanup(item.root);
  }
});

describe("database schema contract", () => {
  it("snapshots tables, columns, checks, and indexes of a new database", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-contract-db-"));
    const store = new FolioStore(path.join(root, "desk.sqlite"));
    opened.push({ root, close: () => store.close() });

    const rows = store.db.prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
       ORDER BY type ASC, name ASC`,
    ).all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;
    const schema = rows
      .map((row) => `[${row.type}] ${row.name} (on ${row.tbl_name}):\n${normalizeSql(row.sql)}`)
      .join("\n\n");
    expect(schema).toContain("CHECK(");
    expect(schema).toContain("CREATE INDEX");
    expect(schema).toMatchSnapshot();
    expect(store.db.pragma("foreign_key_check")).toEqual([]);
  });
});

function normalizeSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",");
}
