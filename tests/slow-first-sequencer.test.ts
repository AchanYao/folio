import { expect, test } from "vitest";
import { SlowFirstSequencer } from "./slow-first-sequencer.js";

function spec(moduleId: string) {
  return {
    moduleId,
    project: {
      name: "folio",
      config: { sequence: { groupOrder: 0 }, isolate: true },
    },
  };
}

test("starts the long end-to-end files before the rest of the suite", async () => {
  const sequencer = new SlowFirstSequencer({
    cache: {
      getTestSpecificationResult: () => ({ failed: false, duration: 1 }),
    },
  } as never);
  const files = [
    spec("/work/tests/workflow-transport-recovery.test.ts"),
    spec("/work/tests/folio.test.ts"),
    spec("/work/tests/task-detail-http.test.tsx"),
    spec("C:\\work\\tests\\install-running-site.test.ts"),
    spec("/work/tests/install.test.ts"),
  ];
  const sorted = await sequencer.sort(files as never);
  expect(sorted.map((file: { moduleId: string }) => file.moduleId.replaceAll("\\", "/"))).toEqual([
    "C:/work/tests/install-running-site.test.ts",
    "/work/tests/folio.test.ts",
    "/work/tests/workflow-transport-recovery.test.ts",
    "/work/tests/task-detail-http.test.tsx",
    "/work/tests/install.test.ts",
  ]);
});
