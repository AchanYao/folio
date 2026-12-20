// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactDto, EvidencePackDto, TaskEvidenceDto } from "../shared/dto/collaboration.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { EvidencePack } from "../client/src/views/detail/acceptance.js";
import { FilesPanel } from "../client/src/views/detail/files.js";

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

const createdAt = "2026-12-20T09:00:00.000Z";

const sampleArtifacts: ArtifactDto[] = [
  { id: "art_win_slash", taskId: "tsk_1", label: "Win slash", href: "D:/Code/sample-project/reports/verdict.md", createdBy: "Builder", createdAt },
  { id: "art_win_back", taskId: "tsk_1", label: "Win backslash", href: "C:\\Program Files\\My App\\report (1).md", createdBy: "Builder", createdAt },
  { id: "art_unc", taskId: "tsk_1", label: "UNC share", href: "\\\\server\\share\\file.md", createdBy: "Builder", createdAt },
  { id: "art_unix", taskId: "tsk_1", label: "Unix path", href: "/tmp/build/output.log", createdBy: "Builder", createdAt },
  { id: "art_https", taskId: "tsk_1", label: "HTTPS doc", href: "https://example.test/doc?x=1#y", createdBy: "Builder", createdAt },
  { id: "art_http", taskId: "tsk_1", label: "HTTP page", href: "http://example.test/page", createdBy: "Builder", createdAt },
];

async function renderNode(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

function assertArtifactLinks(container: Element) {
  const anchors = [...container.querySelectorAll("a")];
  expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
    "https://example.test/doc?x=1#y",
    "http://example.test/page",
  ]);
  for (const anchor of anchors) {
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toBe("noreferrer noopener");
  }
  const text = container.textContent ?? "";
  for (const local of sampleArtifacts.slice(0, 4)) {
    expect(text).toContain(`${local.label} · ${local.href}`);
    expect(container.querySelector(`a[href="${CSS.escape(local.href)}"]`)).toBeNull();
  }
}

describe("artifact href rendering safety", () => {
  it("renders local and Windows drive paths as breakable plain text in FilesPanel", async () => {
    await renderNode(
      <FilesPanel taskId="tsk_1" attachments={[]} artifacts={sampleArtifacts} readOnly onChanged={() => {}} />,
    );
    assertArtifactLinks(host!);
    const breakSpans = [...host!.querySelectorAll("span.break")].map((el) => el.textContent);
    for (const local of sampleArtifacts.slice(0, 4)) {
      expect(breakSpans).toContain(`${local.label} · ${local.href}`);
    }
  });

  it("renders local and Windows drive paths as plain text in EvidencePack", async () => {
    const evidence: TaskEvidenceDto = {
      id: "evd_1",
      taskId: "tsk_1",
      taskStageId: "tstg_1",
      stageName: "Build",
      stageRunId: "run_1",
      runAttempt: 1,
      kind: "check",
      title: "Verification",
      status: "pass",
      summary: "All checks passed",
      command: null,
      commitSha: null,
      filesChanged: [],
      criteriaRefs: [],
      artifactIds: ["art_win_slash", "art_https"],
      attachmentIds: [],
      actorType: "agent",
      actorName: "Builder",
      createdAt,
      currentCycle: true,
    };
    const pack: EvidencePackDto = {
      currentCycleSince: "2026-12-20T08:00:00.000Z",
      evidences: [evidence],
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 1, historicalEvidences: 0, deliveries: 0, attachments: 0, artifacts: sampleArtifacts.length },
    };
    await renderNode(
      <EvidencePack
        pack={pack}
        taskId="tsk_1"
        items={[]}
        runs={[]}
        stages={[]}
        attachments={[]}
        artifacts={sampleArtifacts}
        showRecheck={false}
      />,
    );
    const panel = host!.querySelector(".evidence-pack")!;
    expect(panel).not.toBeNull();
    assertArtifactLinks(panel);
  });
});
