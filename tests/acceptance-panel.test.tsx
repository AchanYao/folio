// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { EvidencePackDto, TaskEvidenceDto } from "../shared/dto/collaboration.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { AcceptanceChecklist, EvidencePack, EvidenceWarning } from "../client/src/views/detail/acceptance.js";

it("keeps evidence coverage advisory, separates history, and leaves decisions operable", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const evidence: TaskEvidenceDto = {
    id: "evd_new", taskId: "tsk_1", taskStageId: "tstg_build", stageName: "Build", stageRunId: "run_2", runAttempt: 2,
    kind: "check", title: "Verification fixture", status: "fail", summary: "Current summary", command: "npm run check", commitSha: null,
    filesChanged: [], criteriaRefs: [
      { itemKey: "one", index: 1, currentItemKey: null, status: "met", note: "First passed" },
      { itemKey: "one#2", index: 3, currentItemKey: "one", status: "unmet", note: "Third failed" },
    ], artifactIds: ["art_1"], attachmentIds: [], actorType: "agent", actorName: "Builder", createdAt: "2026-10-02T10:00:00.000Z", currentCycle: true,
  };
  const pack: EvidencePackDto = {
    currentCycleSince: "2026-10-01T10:00:00.000Z", evidences: [evidence, { ...evidence, id: "evd_old", title: "Old pass", criteriaRefs: [], currentCycle: false }],
    missingCategories: ["diff", "review"], hasFailedCheck: true, counts: { currentEvidences: 1, historicalEvidences: 1, deliveries: 0, attachments: 0, artifacts: 1 },
  };
  const items = [{ itemKey: "one", index: 1, text: "Review the original", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: "unmet" as const }];
  const onCheck = vi.fn();
  const approve = vi.fn();
  async function render(readOnly: boolean, packValue = pack) {
    await act(async () => root.render(<LanguageProvider>
      <EvidenceWarning pack={pack} items={items} />
      <button type="button" onClick={approve}>Approve</button>
      <AcceptanceChecklist items={items} onCheck={onCheck} readOnly={readOnly} showRecheck={!readOnly} currentCycleSince={packValue.currentCycleSince} />
      <EvidencePack pack={packValue} taskId="tsk_1" items={items} runs={[]} stages={[]} attachments={[]} artifacts={[
        { id: "art_1", taskId: "tsk_1", label: "Review artifact", href: "https://example.test/review", createdAt: evidence.createdAt, createdBy: "Builder" },
      ]} />
    </LanguageProvider>));
  }
  try {
    await render(false);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("failed");
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    expect(document.querySelector(".acceptance-checklist")?.textContent).toContain("Coverage: Unmet");
    const refs = document.querySelectorAll(".evidence-refs li");
    expect(refs[0]?.textContent).toBe("Submitted for item 1 (not counted toward current coverage) · Coverage: Met · First passed");
    expect(refs[1]?.textContent).toBe("1. Review the original (Item 3 at submission) · Coverage: Unmet · Third failed");
    await act(async () => checkbox.click());
    expect(onCheck).toHaveBeenCalledWith("one", true);
    await act(async () => document.querySelector("button")?.click());
    expect(approve).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Build #2");
    expect(document.querySelector('a[href="https://example.test/review"]')?.textContent).toBe("Review artifact");
    const history = [...document.querySelectorAll("details")].find((item) => item.querySelector("summary")?.textContent?.includes("Historical evidence"));
    expect(history?.open).toBe(false);
    expect(history?.textContent).toContain("Old pass");
    expect(document.body.textContent).toContain("A new round has started.");
    await render(true, { ...pack, evidences: pack.evidences.filter((item) => !item.currentCycle), hasFailedCheck: false,
      counts: { ...pack.counts, currentEvidences: 0 } });
    expect(checkbox.disabled).toBe(true);
    expect(document.body.textContent).not.toContain("A new round has started.");
    expect(document.querySelector(".evidence-pack")?.textContent).toContain("No structured evidence provided for this round.");
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    vi.unstubAllGlobals();
  }
});
