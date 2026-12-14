import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";

// These files do real installs or CLI start/stop. Starting them after the rest
// of the suite leaves one core busy for the whole tail.
const SLOW_FIRST = [
  "/tests/install-running-site.test.ts",
  "/tests/folio.test.ts",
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
