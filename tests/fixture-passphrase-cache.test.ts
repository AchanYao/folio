import { afterEach, expect, test } from "vitest";
import { verifySecret } from "../server/crypto.js";
import { boot, cleanup } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

test("reuses one real scrypt hash for the shared fixture passphrase", async () => {
  const first = await boot();
  roots.push(first.root);
  const second = await boot();
  roots.push(second.root);
  try {
    const hash = first.store.settings.getSetting("owner_hash");
    expect(hash).toBeTruthy();
    expect(second.store.settings.getSetting("owner_hash")).toBe(hash);
    expect(verifySecret(first.passphrase, hash ?? "")).toBe(true);
    expect(verifySecret("other passphrase", hash ?? "")).toBe(false);
  } finally {
    await first.close();
    await second.close();
  }
});
