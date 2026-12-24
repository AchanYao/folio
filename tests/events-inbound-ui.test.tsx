// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Events } from "../client/src/views/events.js";
import type { EventSourceDto } from "../shared/dto/events.js";

let root: Root | undefined;

async function mount(view: ReactNode, respond: (url: string, method: string, body: string | undefined) => unknown) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const result = respond(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
    return result instanceof Response ? result : Response.json(result);
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />{view}<Feedback /></LanguageProvider>));
  return host;
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

async function choose(language: "en" | "zh-CN") {
  const picker = document.querySelector(".language-select") as HTMLSelectElement;
  await act(async () => {
    picker.value = language;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function setValue(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

function field(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll(".field")].find((node) => node.querySelector(".field-label")?.textContent === label);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("preserves authors-only rule as non-catchAll, toggles collapsed GitHub reference disclosure, and submits author in simulated delivery", async () => {
  const savedPayloads: unknown[] = [];
  const dryRunPayloads: unknown[] = [];
  const ingestPayloads: unknown[] = [];
  const now = "2026-12-24T00:00:00.000Z";
  const githubSource: EventSourceDto = {
    id: "src_gh",
    name: "GitHub Main",
    sourceType: "github",
    enabled: true,
    hasWebhookSecret: true,
    defaultProjectId: null,
    defaultTemplateId: null,
    autoStart: false,
    routingRules: [
      { match: { authors: ["dependabot[bot]"] }, action: "ignore" },
    ],
    createdAt: now,
    updatedAt: now,
  };

  await mount(<Events projects={[]} onOpenTask={() => {}} />, (url, method, body) => {
    if (url === "/api/event-sources" && method === "GET") return { sources: [githubSource] };
    if (url === "/api/event-sources/src_gh" && method === "PATCH") {
      savedPayloads.push(JSON.parse(body ?? ""));
      return { source: githubSource };
    }
    if (url === "/api/events?limit=50") return { events: [] };
    if (url === "/api/templates") return { templates: [] };
    if (url === "/api/events/dry-run") {
      dryRunPayloads.push(JSON.parse(body ?? ""));
      return { summaryText: "会忽略。" };
    }
    if (url === "/api/events/ingest") {
      ingestPayloads.push(JSON.parse(body ?? ""));
      return { status: "ignored", task: null };
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });

  // Open edit mode for GitHub source.
  await click(button("Edit event source"));

  // Authors-only rule must NOT be misclassified as catchAll!
  const catchAllBox = document.querySelector<HTMLInputElement>(".stage-box input[type=checkbox]")!;
  expect(catchAllBox.checked).toBe(false);
  expect(document.querySelector('[aria-label="Remove dependabot[bot] from Any author matches"]')).not.toBeNull();

  // GitHub Disclosure is rendered only for github sourceType and is collapsed by default.
  const disclosure = document.querySelector<HTMLDetailsElement>("details.ui-disclosure")!;
  expect(disclosure).not.toBeNull();
  expect(disclosure.open).toBe(false);
  expect(disclosure.textContent).toContain("GitHub events & folio.* reference");
  expect(disclosure.textContent).toContain("ci.workflow_failed");
  expect(disclosure.textContent).toContain("folio.branch");
  expect(disclosure.textContent).toContain("Dry run validates routing and merge behavior for normalized events only");

  // Switch to zh-CN and verify bilingual labels & disclosure copy.
  await choose("zh-CN");
  expect(disclosure.textContent).toContain("GitHub 常用事件与 folio.* 速查");
  expect(disclosure.textContent).toContain("试运行校验规范化事件的路由与归并，不含原始 Webhook 验签与载荷归一化。");
  expect(document.querySelector('[aria-label="删除作者任一命中 dependabot[bot]"]')).not.toBeNull();

  // Add a second author token and submit -> saves match.authors cleanly.
  const authorInput = document.querySelector<HTMLInputElement>('[aria-label="作者任一命中新值"]')!;
  await setValue(authorInput, "renovate[bot]");
  await click(button("添加", authorInput.parentElement!));

  // Switching sourceType away from github hides the GitHub disclosure; switching back restores it.
  const typeSelect = field("类型")!.querySelector("select")!;
  await setValue(typeSelect, "generic");
  expect(document.querySelector("details.ui-disclosure")).toBeNull();
  await setValue(typeSelect, "github");
  expect(document.querySelector("details.ui-disclosure")).not.toBeNull();

  const editForm = document.querySelector("form")!;
  await act(async () => editForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(savedPayloads).toEqual([
    expect.objectContaining({
      sourceType: "github",
      routingRules: [{ action: "ignore", match: { authors: ["dependabot[bot]", "renovate[bot]"] } }],
    }),
  ]);

  // Simulated delivery form exposes optional author field in both languages and sends it on dry-run & ingest.
  await click(button("手动模拟投递"));
  const ingestForm = document.querySelector("form")!;
  expect(field("作者（选填）", ingestForm)).toBeDefined();
  await choose("en");
  expect(field("Author (optional)", ingestForm)).toBeDefined();

  await setValue(ingestForm.querySelector<HTMLSelectElement>('[name="sourceTypeMode"]')!, "github");
  await setValue(ingestForm.querySelector<HTMLInputElement>('[name="externalKey"]')!, "acme/folio#1");
  await setValue(ingestForm.querySelector<HTMLInputElement>('[name="title"]')!, "Check author");
  await setValue(ingestForm.querySelector<HTMLInputElement>('[name="author"]')!, "  dependabot[bot]  ");

  await act(async () => ingestForm.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button("Dry run", ingestForm)! })));
  expect(dryRunPayloads).toEqual([expect.objectContaining({ author: "dependabot[bot]" })]);

  await act(async () => ingestForm.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button("Deliver", ingestForm)! })));
  expect(ingestPayloads).toEqual([expect.objectContaining({ author: "dependabot[bot]" })]);
});
