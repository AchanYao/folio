import { readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { byCodePoint, collectSchemaContractSnapshot } from "./db-schema-contract.js";
import { cleanup } from "./helpers.js";

const CONTRACT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "contracts", "db-schema");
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
  it("matches per-table contracts, PRAGMA table_info, indexes, checks, and foreign keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-contract-db-"));
    const store = new FolioStore(path.join(root, "desk.sqlite"));
    opened.push({ root, close: () => store.close() });

    const snapshot = collectSchemaContractSnapshot(store.db);
    expect(snapshot.unexpectedTypes).toEqual([]);
    expect(snapshot.tables.length).toBeGreaterThan(0);

    for (const table of snapshot.tables) {
      expect(table.parsedColumns, `column mismatch on table "${table.name}"`).toEqual(table.pragmaColumns);
      await expect(table.contract).toMatchFileSnapshot(path.join(CONTRACT_DIR, `${table.name}.txt`));
    }

    expect(snapshot.allText).toContain("CHECK(");
    expect(snapshot.allText).toContain("CREATE INDEX");
    expect(snapshot.foreignKeyViolations).toEqual([]);

    // Enforce strict 1-to-1 bijection between contract files and actual tables.
    const entries = readdirSync(CONTRACT_DIR, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
    const unexpectedEntries = entries
      .filter((entry) => !entry.isFile() || !entry.name.endsWith(".txt"))
      .map((entry) => entry.name);
    expect(unexpectedEntries).toEqual([]);

    const contractTables = entries
      .map((entry) => entry.name.slice(0, -4))
      .sort(byCodePoint);
    const actualTables = snapshot.tables.map((table) => table.name);
    expect(contractTables).toEqual(actualTables);
  });
});
