// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectDto } from "../shared/dto/task.js";
import type { ShareView } from "../shared/share-link.js";
import { DeckEntry } from "../client/src/features/overview/deck-entry.js";
import { AppShell } from "../client/src/features/shell/app-shell.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { ShareLanding, SharePage } from "../client/src/views/share-page.js";
import { loadClientStylesCss } from "./css-helpers.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function readStyle(name: string): string {
  return readFileSync(`client/src/styles/${name}`, "utf8");
}

function findRules(selector: string): CSSStyleRule[] {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(loadClientStylesCss());
  const collected: CSSStyleRule[] = [];
  const walk = (list: CSSRuleList) => {
    for (const entry of list) {
      if (entry instanceof CSSStyleRule && entry.selectorText === selector) collected.push(entry);
      if ("cssRules" in entry && !(entry instanceof CSSKeyframesRule)) walk(entry.cssRules as CSSRuleList);
    }
  };
  walk(sheet.cssRules);
  return collected;
}

const sampleProject: ProjectDto = {
  id: "prj_test",
  name: "Folio",
  isDefault: true,
  summary: "Test project",
  defaultTemplateId: null,
  defaultConnectionId: null,
  defaultCwd: "",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  worktreeBase: null,
  worktreeEnabled: false,
  version: 1,
  archivedAt: null,
  createdAt: "2027-01-01T00:00:00.000Z",
  updatedAt: "2027-01-01T00:00:00.000Z",
  counts: { backlog: 0, in_progress: 0, awaiting_review: 0, blocked: 0, done: 0, closed: 0 },
};

const sampleShare: ShareView = {
  expiresAt: "2099-01-01T00:00:00.000Z",
  includeComments: true,
  includeWorkflow: true,
  task: {
    title: "Long shared task",
    status: "in_progress",
    workflowState: "running",
    updatedAt: "2027-01-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    currentStage: { name: "Build", position: 0, total: 1 },
  },
  stages: [{ position: 0, name: "Build", status: "active", isCurrent: true, kind: "agent", autoAdvance: true, latestRun: null }],
  comments: [{ actorType: "human", actorName: "Owner", body: "Long body", createdAt: "2027-01-01T00:00:00.000Z" }],
};

let root: Root | null = null;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("locks root document outer scroll and aligns html/body ground to --canvas", () => {
  const base = readStyle("base.css");
  expect(base).toMatch(/html,\s*body,\s*#root\s*\{[^}]*height:\s*100%/);
  expect(base).toMatch(/html,\s*body,\s*#root\s*\{[^}]*overflow:\s*hidden/);
  expect(base).toMatch(/html,\s*body,\s*#root\s*\{[^}]*overflow:\s*clip/);
  expect(base).toMatch(/html,\s*body,\s*#root\s*\{[^}]*overscroll-behavior:\s*none/);
  expect(base).toMatch(/html,\s*body\s*\{[^}]*background:\s*hsl\(var\(--canvas\)\)/);
  expect(base).toMatch(/body\s*\{[^}]*position:\s*relative/);
  expect(base).not.toMatch(/body\s*\{[^}]*background:\s*hsl\(var\(--background\)\)/);
});

it("docks .entry-dock in flex flow without position: fixed and removes legacy fixed dead-zone spacing", () => {
  const shell = readStyle("shell.css");
  const inbox = readStyle("inbox.css");
  const responsive = readStyle("responsive.css");

  const entryDockRules = findRules(".entry-dock");
  expect(entryDockRules.length).toBeGreaterThan(0);
  for (const r of entryDockRules) {
    expect(r.style.getPropertyValue("position")).not.toBe("fixed");
  }
  expect(shell).toMatch(/\.entry-dock\s*\{[^}]*flex:\s*none/);
  expect(shell).toMatch(/\.entry-dock\s*\{[^}]*position:\s*relative/);
  expect(shell).toMatch(/\.main-dock\s*\{[^}]*flex:\s*none/);
  expect(shell).toMatch(/\.main-dock:empty\s*\{\s*display:\s*none;\s*\}/);
  expect(shell).not.toMatch(/\.main\s*\{[^}]*overflow:\s*(?:hidden|clip)/);
  expect(shell).toMatch(/\.main:has\(\.inbox-workspace\[data-open="true"\]\[data-wide="true"\]\)\s+\.main-dock/);
  expect(shell).toMatch(/\.deck-wrap\s*\{[^}]*padding:\s*4px clamp\(0px, 2vw, 16px\) (?:24|28|32)px/);
  expect(responsive).not.toMatch(/\.deck-wrap\s*\{[^}]*padding-bottom:\s*140px/);
  expect(inbox).not.toMatch(/\.fc-wrap\s*\{[^}]*padding-bottom:\s*168px/);
  expect(inbox).toMatch(/\.fc-selection-dock\s*\{[^}]*bottom:\s*12px/);
  expect(inbox).toMatch(/\.fc-selection-dock\s*\{[^}]*z-index:\s*20/);
  expect(responsive).not.toMatch(/\.fc-selection-dock\s*\{[^}]*bottom:\s*132px/);
});

it("gives standalone SharePage and Login/SessionGate independent scroll containers", () => {
  const settings = readStyle("settings.css");
  const hosts = readStyle("hosts-schedules.css");

  expect(settings).toMatch(/\.share-shell\s*\{[^}]*height:\s*100dvh/);
  expect(settings).toMatch(/\.share-shell\s*\{[^}]*overflow-y:\s*auto/);
  expect(settings).toMatch(/\.share-shell\s*\{[^}]*overscroll-behavior:\s*contain/);
  expect(settings).toMatch(/\.share-shell\s*\{[^}]*background:\s*hsl\(var\(--canvas\)\)/);

  expect(hosts).toMatch(/\.login\s*\{[^}]*height:\s*100%/);
  expect(hosts).toMatch(/\.login\s*\{[^}]*overflow-y:\s*auto/);
});

it("portals DeckEntry into .main > .main-dock inside AppShell and falls back in-place when standalone", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <AppShell
          demo={false}
          view="overview"
          inboxCount={0}
          connections={[]}
          onGo={() => {}}
          onOpenShare={() => {}}
          onShowTasks={() => {}}
          onOpenPending={() => {}}
          authRequired={false}
          onExpired={() => {}}
          onOpenSearch={() => {}}
          platform="other"
          search={null}
          contentRef={{ current: null }}
          extra={null}
        >
          <div className="inbox-workspace" data-open="true" data-wide="true">
            <div className="inbox-master">
              <DeckEntry
                projects={[sampleProject]}
                connections={[]}
                templates={[]}
                onChanged={() => {}}
                onOpenTask={() => {}}
                onOpenCreateTask={() => {}}
              />
            </div>
          </div>
        </AppShell>
      </LanguageProvider>,
    );
  });

  const main = host.querySelector(".main")!;
  const content = main.querySelector(".content")!;
  const mainDock = main.querySelector(":scope > .main-dock")!;
  const entryDock = mainDock.querySelector(":scope > .entry-dock");
  expect(mainDock).not.toBeNull();
  expect(entryDock).not.toBeNull();
  expect(content.querySelector(".entry-dock")).toBeNull();

  // Standalone DeckEntry without AppShell degrades to in-place rendering.
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <div className="standalone-host">
          <DeckEntry
            projects={[sampleProject]}
            connections={[]}
            templates={[]}
            onChanged={() => {}}
            onOpenTask={() => {}}
            onOpenCreateTask={() => {}}
          />
        </div>
      </LanguageProvider>,
    );
  });
  expect(host.querySelector(".standalone-host > .entry-dock")).not.toBeNull();
});

it("wraps standalone SharePage in .share-shell while preserving .share-page and keeping ShareLanding shell-free", async () => {
  window.history.replaceState(null, "", "/share#fsh_scroll");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(sampleShare)));

  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);

  await act(async () => {
    root!.render(
      <LanguageProvider>
        <SharePage />
      </LanguageProvider>,
    );
  });

  expect(host.querySelector(".share-shell > main.share-page")).not.toBeNull();
  expect(host.querySelector(".share-page")?.textContent).toContain("Long shared task");

  // Unavailable state also keeps the scroll shell wrapper.
  window.history.replaceState(null, "", "/share");
  await act(async () => {
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(host.querySelector(".share-shell > main.share-page")).not.toBeNull();

  // ShareLanding is rendered inside AppShell/.content, so it must not double-wrap .share-shell.
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <ShareLanding onBack={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(host.querySelector(".share-shell")).toBeNull();
  expect(host.querySelector("main.share-page.share-landing")).not.toBeNull();
});
