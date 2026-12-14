import type Database from "better-sqlite3";

export function sqlInList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ");
}

export function ensureColumn(db: Database.Database, table: string, name: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}
