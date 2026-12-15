// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { TaskStageDto } from "@shared/dto/workflow";
import { Pipeline } from "../client/src/views/detail/pipeline.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

it("shows configured models and the custom-workflow mark without an editor", async () => {
  const pending = stage("pending", "omp/cheap/model", "fast", "low");
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(Pipeline, {
      stages: [stage("active", "omp/viate/grok-4.7", null, null), pending],
      runs: [],
      currentStageId: "stg_active",
      currentRunId: null,
      autoRejectCount: 0,
      reuseStageAgent: false,
      maxRejects: 3,
      customWorkflow: true,
      onResetRejectCount: async () => {},
      onSavePolicy: async () => {},
    }));
  });
  expect(document.querySelector(".pipeline-top")?.textContent).toContain("自定义流程");
  await act(async () => {
    [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("开发"))?.click();
  });
  expect(document.body.textContent).toContain("配置的模型");
  expect(document.body.textContent).toContain("首选");
  expect(document.body.textContent).toContain("omp/cheap/model · fast · low");
  expect(document.body.textContent).not.toContain("添加模型");
  expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth + 1);
});

function stage(status: TaskStageDto["status"], provider: string, modeId: string | null, thinkingOptionId: string | null): TaskStageDto {
  const pending = status === "pending";
  return {
    id: pending ? "stg_pending" : "stg_active",
    taskId: "tsk_1",
    sourceStageId: null,
    position: pending ? 1 : 0,
    name: pending ? "开发" : "立项",
    kind: "agent",
    promptTemplate: "",
    connectionId: null,
    cwd: null,
    provider,
    modeId,
    thinkingOptionId,
    modelCandidates: [{ provider, modeId, thinkingOptionId }],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    maxConcurrency: null,
    concurrencyKey: null,
    status,
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  };
}
