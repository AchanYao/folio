import path from "node:path";
import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { SlowFirstSequencer } from "./tests/slow-first-sequencer.js";
import { readAppearancePalette } from "./client/appearance-html.js";

const cores = availableParallelism();
// The running-site install spawns npm and vite. Filling every core with
// workers slows that file by more than the other files gain. Two thirds of
// the host CPUs (minimum one) leaves that headroom, including on 2-core CI.
const maxWorkers = Math.max(1, Math.round((cores * 2) / 3));

export default defineConfig({
  define: { __FOLIO_APPEARANCE_PALETTE__: JSON.stringify(readAppearancePalette()) },
  resolve: {
    alias: {
      "@": path.resolve("client/src"),
      "@shared": path.resolve("shared"),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["tests/setup-interface-language.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // Forks isolate better-sqlite3 and per-file module state.
    pool: "forks",
    fileParallelism: true,
    maxWorkers,
    sequence: {
      sequencer: SlowFirstSequencer,
    },
  },
});
