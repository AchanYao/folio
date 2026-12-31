// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";

let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("marks the default project, keeps it undeletable, and selects it unless a board filter is active", async () => {
  localStorage.setItem("folio.onboarding.v1", "skipped");
  localStorage.setItem("folio.interface-language", "zh-CN");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0]));
  const named = {
    id: "prj_named", name: "folio-task", summary: "手工同名", isDefault: false, defaultTemplateId: null,
    defaultConnectionId: null, defaultCwd: "", schedulingPolicy: "continue_current",
    worktreeBase: null, worktreeEnabled: true, createdAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z", counts,
  };
  const fallback = {
    ...named, id: DEFAULT_PROJECT_ID, summary: "兜底", isDefault: true, updatedAt: "2026-01-01T00:00:00.000Z",
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/projects") return Response.json({ projects: [named, fallback] });
    if (url === "/api/templates") return Response.json({ templates: [] });
    if (url.startsWith("/api/tasks")) return Response.json({ tasks: [] });
    return Response.json({ [url.split(/[/?]/)[2] ?? "items"]: [] });
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));

  const rows = [...host.querySelectorAll<HTMLTableRowElement>("#overview-projects tbody tr")];
  expect(rows).toHaveLength(2);
  const namedRow = rows.find((row) => row.textContent?.includes("手工同名"));
  const defaultRow = rows.find((row) => row.textContent?.includes("兜底"));
  expect(namedRow?.textContent).not.toContain("默认");
  expect(defaultRow?.querySelector(".chip")?.textContent).toBe("默认");
  expect(namedRow?.textContent).toContain("归档");
  expect(namedRow?.textContent).not.toContain("删除");
  expect([...defaultRow?.querySelectorAll("button") ?? []].map((button) => button.textContent)).toEqual(["folio-task", "编辑"]);

  await click("编辑", defaultRow ?? null);
  const editor = dialog();
  expect(editor.textContent).toContain("默认项目不能删除。");
  expect(editor.textContent).not.toContain("删除项目");
  await pressEscape();

  await openNewTask();
  const taskDialog = dialog();
  const select = taskDialog.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!;
  expect(select.value).toBe(DEFAULT_PROJECT_ID);
  expect([...select.options].map((option) => option.text)).toEqual(["folio-task", "folio-task（默认）"]);
  await pressEscape();

  await click("folio-task", namedRow ?? null);
  await openNewTask();
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_named");
});

async function pressEscape() {
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
}

async function openNewTask() {
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
}

function dialog(): HTMLElement {
  const open = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(open).toBeTruthy();
  return open!;
}

async function click(label: string, area: ParentNode | null) {
  const button = [...area?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
}
