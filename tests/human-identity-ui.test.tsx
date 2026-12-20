// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { formatWhen } from "../client/src/lib/format.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { ActivityLogSection } from "../client/src/views/detail/activity-log.js";

const at = "2026-06-01T10:00:00.000Z";
let view: Root | undefined;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = undefined;
  document.body.replaceChildren();
  localStorage.clear();
});

it.each(["zh-CN", "en"] as const)("shows the human signature User unchanged in %s", async (language) => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view?.render(
    <LanguageProvider>
      <ActivityPanel
        taskId="tsk_1"
        comments={[{
          id: "cmt_1", taskId: "tsk_1", seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "User", body: "请看", createdAt: at,
          kind: "note", status: null, scope: "task", scopeStageId: null, summary: "请看", items: [], parentCommentId: null, targetItemId: null,
          resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
        }]}
        onChanged={() => undefined}
      />
      <ActivityLogSection activity={[
        { id: "act_agent", taskId: "tsk_1", kind: "delivered", actorType: "agent", actorName: "记录员", body: "已交付", createdAt: at },
        { id: "act_system", taskId: "tsk_1", kind: "delivered", actorType: "system", actorName: "Folio", body: "系统记录", createdAt: at },
      ]} />
    </LanguageProvider>,
  ));
  await act(async () => document.querySelector<HTMLElement>(".activity-log > summary")?.click());
  const comment = language === "zh-CN" ? "人工" : "Human";
  const flow = language === "zh-CN" ? "流程" : "Workflow";
  expect([...document.querySelectorAll(".comment-meta")].map((node) => node.textContent)).toEqual([
    `User · ${comment} · ${formatWhen(at, language)}`,
    `记录员 · ${flow} · ${formatWhen(at, language)}`,
    `Folio · ${flow} · ${formatWhen(at, language)}`,
  ]);
  expect(document.body.textContent).not.toContain("用户");
  expect(document.body.textContent).not.toContain("负责人");
});
