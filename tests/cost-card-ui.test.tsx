// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { TaskCostSummaryDto } from "@shared/dto/task";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { CostCard } from "../client/src/views/detail/cost-card.js";

let view: Root | null = null;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
});

function cost(overrides: Partial<TaskCostSummaryDto> = {}): TaskCostSummaryDto {
  return {
    inputTokens: 134_000,
    cachedInputTokens: 0,
    outputTokens: 2_500,
    totalCostUsd: 0,
    usageCoverage: { totalAgentRuns: 1, reportedTokenRuns: 1, reportedCostRuns: 1 },
    contextWindow: { usedTokens: 134_000, maxTokens: 1_050_000, ratio: 0.13, runId: "run_1", stageName: "开发", observedAt: null },
    duration: { activeRunMs: 3_725_000, wallClockMs: 86_400_000 },
    rejects: { totalRejects: 2, currentAutoRejectCount: 1, softLimit: 3, hardLimit: 6 },
    ...overrides,
  };
}

async function render(summary: TaskCostSummaryDto | null, currentRunId = "run_1", language = "zh-CN") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(CostCard, { summary, currentRunId })));
  });
  return host;
}

it("keeps a reported zero cost and full usage distinct from missing data", async () => {
  const host = await render(cost());
  expect(host.textContent).toContain("成本与上下文");
  expect(host.textContent).toContain("$0.00");
  expect(host.textContent).not.toContain("未提供");
  expect(host.textContent).toContain("134k / 1.05M");
  expect(host.textContent).toContain("(13%)");
  expect(host.textContent).toContain("运行累计耗时");
  expect(host.textContent).toContain("1h 2m");
  expect(host.textContent).toContain("1d 0h");
  expect(host.textContent).toContain("历史打回 2 次");
  expect(host.textContent).toMatch(/1\/3.*6/u);
  expect(host.querySelector("progress")?.getAttribute("value")).toBe("134000");
});

it("labels missing usage as not reported instead of inventing zeroes", async () => {
  const host = await render(cost({
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    totalCostUsd: null,
    usageCoverage: { totalAgentRuns: 2, reportedTokenRuns: 0, reportedCostRuns: 0 },
    contextWindow: null,
    duration: { activeRunMs: 0, wallClockMs: null },
    rejects: { totalRejects: 0, currentAutoRejectCount: 0, softLimit: 3, hardLimit: 6 },
  }));
  expect(host.textContent).toContain("未回报");
  expect(host.textContent).toContain("未提供");
  expect(host.textContent).not.toContain("$0.00");
  expect(host.textContent).toContain("尚未开始");
  expect(host.querySelector("progress")).toBeNull();
  expect(host.textContent).toContain("基于 0/2 次代理运行（部分未回报）");
});

it("keeps a sub-display-precision positive charge distinct from zero and missing cost", async () => {
  const host = await render(cost({ totalCostUsd: 0.00001 }), "run_1", "en");
  expect(host.querySelector(".cost-grid")?.textContent).toContain("<$0.0001");
});

it("shows partial coverage and falls back to the last reporting run", async () => {
  const host = await render(cost({
    totalCostUsd: null,
    usageCoverage: { totalAgentRuns: 2, reportedTokenRuns: 1, reportedCostRuns: 0 },
    contextWindow: { usedTokens: 500, maxTokens: 1_000, ratio: null, runId: "run_0", stageName: "评审", observedAt: null },
  }));
  expect(host.textContent).toContain("基于 1/2 次代理运行（部分未回报）");
  expect(host.textContent).toContain("0/2");
  expect(host.textContent).toContain("回退自 评审");
  expect(host.textContent).toContain("500 / 1,000");
  expect(host.textContent).toContain("(50%)");
});

it("renders the same honest numbers in English", async () => {
  const host = await render(cost({
    totalCostUsd: 0.42,
    usageCoverage: { totalAgentRuns: 2, reportedTokenRuns: 1, reportedCostRuns: 1 },
  }), "run_1", "en");
  expect(host.textContent).toContain("Cost & context");
  expect(host.textContent).toContain("$0.42");
  expect(host.textContent).toContain("Based on 1/2 agent runs (partial)");
  expect(host.textContent).toContain("Cost reported by 1/2 runs");
  expect(host.textContent).toContain("Active run time");
  expect(host.textContent).toContain("Total elapsed");
});

it("collapses detailed metrics into a compact single-row summary by default", async () => {
  const host = await render(cost());
  const card = host.querySelector<HTMLDetailsElement>("details.cost-card")!;
  expect(card).not.toBeNull();
  expect(card.open).toBe(false);
  const summary = card.querySelector<HTMLElement>(".ui-disclosure-summary")!;
  expect(summary.textContent).toContain("成本与上下文");
  expect(summary.textContent).toContain("$0.00");
  expect(summary.textContent).toContain("134k / 1.05M");
  expect(summary.textContent).toContain("(13%)");
  expect(summary.textContent).toContain("1h 2m");
  expect(summary.textContent).toContain("历史打回 2 次");
  expect(card.querySelector(".cost-coverage")?.textContent).toContain("基于 1/1 次代理运行");
  expect(card.querySelectorAll(".cost-grid .cost-item")).toHaveLength(5);
  await act(async () => summary.click());
  expect(card.open).toBe(true);
});
