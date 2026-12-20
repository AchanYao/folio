import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";

// These files do real installs, CLI start/stop, subprocess launches, or heavy
// typecheck/UI integration. Starting them first avoids leaving one core busy
// for the tail of the suite.
const SLOW_FIRST = [
  "/tests/install-running-site.test.ts",
  "/tests/folio.test.ts",
  "/tests/container-typecheck-gate.test.ts",
  "/tests/workflow-transport-recovery.test.ts",
  "/tests/task-detail-http.test.tsx",
  "/tests/install.test.ts",
  "/tests/folioctl.test.ts",
  "/tests/observability.test.ts",
];

export function slowFileRank(moduleId: string): number {
  const normalized = moduleId.replaceAll("\\", "/");
  const index = SLOW_FIRST.findIndex((suffix) => normalized.endsWith(suffix));
  return index === -1 ? SLOW_FIRST.length : index;
}

export class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return sorted.sort((a, b) => slowFileRank(a.moduleId) - slowFileRank(b.moduleId));
  }
}
