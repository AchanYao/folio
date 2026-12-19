// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { Pipeline } from "../client/src/views/detail/pipeline.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

it("keeps a last message out of the current attempt summary and inside collapsed run information", async () => {
  const message = "## 结论\n完整分析写在评论里";
  const stage = taskStage();
  const run = stageRun(stage.id, message);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(Pipeline, {
      stages: [stage],
      runs: [run],
      currentStageId: stage.id,
      currentRunId: run.id,
      autoRejectCount: 0,
      reuseStageAgent: false,
      maxRejects: 3,
      onResetRejectCount: async () => {},
      onSavePolicy: async () => {},
    }));
  });
  const result = document.querySelector<HTMLElement>(".run-result")!;
  expect([...result.children].some((child) => child.tagName === "P")).toBe(false);
  const disclosure = result.querySelector<HTMLDetailsElement>("details.ui-disclosure")!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector("summary")?.textContent).toContain("运行信息");
  const runInfo = disclosure.querySelector(".run-info")!;
  expect(runInfo.textContent).toContain(message);
  await act(async () => {
    (disclosure.querySelector("summary") as HTMLElement).click();
  });
  expect(disclosure.open).toBe(true);
  expect(disclosure.textContent).toContain(message);
});

function taskStage(): TaskStageDto {
  const createdAt = "2026-11-30T00:00:00.000Z";
  return {
    id: "stg_1", taskId: "tsk_1", sourceStageId: null, position: 0, name: "开发", kind: "agent", promptTemplate: "",
    connectionId: "con_1", cwd: "/work/app", provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: false, delaySeconds: null, timeoutSeconds: null,
    timeoutEscalation: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, status: "active",
    createdAt, updatedAt: createdAt, maxConcurrency: null, concurrencyKey: null,
  };
}

function stageRun(taskStageId: string, lastMessage: string): StageRunDto {
  const createdAt = "2026-11-30T00:00:00.000Z";
  return {
    id: "run_1", taskId: "tsk_1", taskStageId, attempt: 1, kind: "agent", status: "awaiting_delivery",
    connectionId: "con_1", paseoAgentId: "agt_1", paseoAgentTitle: "开发", provider: "omp/viate/grok-4.7", candidateIndex: 0,
    fallbackHistory: [], cwd: "/work/app", wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage, error: null,
    startedAt: createdAt, finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
}
