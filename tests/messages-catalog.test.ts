import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MESSAGE_CATALOGS, translate, type MessageKey } from "../client/src/lib/messages.js";

// Locked copy for the split catalog. Later additions (S51 and after) update this
// fixture in the same change. Only the seven generated numeric suffixes were renamed.
const expected = JSON.parse(readFileSync(new URL("./fixtures/message-catalog.json", import.meta.url), "utf8")) as Record<string, readonly [string, string, string?, number?]>;

const numericSuffixAllow: Record<string, true> = {
  modelSwitchSample402: true,
  modelSwitchSample429: true,
};

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\d+)\}/g)].map((match) => match[1]).sort();
}

type MessageKeyIsClosed = string extends MessageKey ? true : false;
const messageKeyIsClosed: MessageKeyIsClosed = false;
void messageKeyIsClosed;

it("keeps every message catalog bilingual, disjoint, and equal to the locked copy", () => {
  const seen = new Map<string, readonly [string, string, string?, number?]>();
  const duplicates: string[] = [];
  const problems: string[] = [];
  for (const catalog of MESSAGE_CATALOGS) {
    for (const [key, entry] of Object.entries(catalog)) {
      if (seen.has(key)) duplicates.push(key);
      const [zhCN, en, third, fourth] = entry;
      if (zhCN === "" || en === "") problems.push(`${key} empty`);
      let enSingular: string | undefined;
      let countIndex: number | undefined;
      if (fourth !== undefined) {
        if (typeof third !== "string" || third === "") problems.push(`${key} singular`);
        if (typeof fourth !== "number" || !Number.isInteger(fourth) || fourth < 0) problems.push(`${key} count`);
        enSingular = typeof third === "string" ? third : undefined;
        countIndex = fourth;
      } else if (third !== undefined) {
        if (typeof third !== "string" || third === "") problems.push(`${key} singular`);
        enSingular = typeof third === "string" ? third : undefined;
      }
      const zhPlaceholders = placeholders(zhCN);
      if (placeholders(en).join() !== zhPlaceholders.join()) problems.push(`${key} en placeholders`);
      if (enSingular !== undefined && placeholders(enSingular).join() !== zhPlaceholders.join()) problems.push(`${key} singular placeholders`);
      if (/\d$/.test(key) && !numericSuffixAllow[key]) problems.push(`${key} numeric suffix`);
      const normalized = countIndex === undefined
        ? (enSingular === undefined ? [zhCN, en] as const : [zhCN, en, enSingular] as const)
        : [zhCN, en, enSingular ?? "", countIndex] as const;
      seen.set(key, normalized);
    }
  }

  expect(duplicates).toEqual([]);
  expect(problems).toEqual([]);
  expect([...seen.keys()].sort()).toEqual(Object.keys(expected).sort());
  for (const [key, entry] of seen) {
    expect(entry, key).toEqual(expected[key]);
    expect(translate("zh-CN", key as MessageKey)).toBe(entry[0]);
    expect(translate("en", key as MessageKey)).toBe(entry[1]);
  }
  expect(seen.size).toBeGreaterThan(0);
});
