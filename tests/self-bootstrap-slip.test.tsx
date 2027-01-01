// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDto } from "../shared/dto/task.js";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { ThemeProvider } from "../client/src/lib/theme.js";
import {
  buildSelfBootstrapDescription,
  collectPageContext,
  describePickedElement,
  isSensitiveOrIgnoredElement,
  redactSecrets,
  sanitizePathname,
} from "../client/src/features/self-bootstrap/collector.js";
import { useSelfBootstrap } from "../client/src/features/self-bootstrap/use-self-bootstrap.js";
import { isInsideBootstrapSlip, SelfBootstrapSlip } from "../client/src/features/self-bootstrap/self-bootstrap-slip.js";
import { isSelfBootstrapModShortcut } from "../client/src/lib/shortcuts.js";
import { useSheetFind } from "../client/src/views/detail/sheet/sheet-find.js";
import { useRef } from "react";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const activeProj: ProjectDto = {
  id: "prj_active",
  name: "Active Project",
  isDefault: true,
  summary: "",
  defaultTemplateId: null,
  defaultConnectionId: "con_1",
  defaultCwd: "/repo",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  worktreeBase: null,
  worktreeEnabled: true,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
};

const archivedProj: ProjectDto = {
  ...activeProj,
  id: "prj_archived",
  name: "Archived",
  isDefault: false,
  archivedAt: "2026-02-01T00:00:00.000Z",
};

describe("self-bootstrap whitelist collector & privacy shield", () => {
  it("strips query/hash, redacts runtime-constructed token patterns, and never reads storage or cookies", () => {
    const fakeRunTok = ["folio", "run", "ab12cd34"].join("_");
    const fakeDeskTok = ["desk", "xy98zw76"].join("_");
    const fakeBearer = ["Bearer", ["tok", "secretvalue"].join("")].join(" ");
    const fakeJwt = [["eyJ", "hbGciOiJ"].join(""), ["eyJ", "zdWIiOiJ"].join(""), "c2lnbmF0dXJl"].join(".");
    window.history.replaceState(null, "", `/tasks/tsk_1?token=${fakeDeskTok}#secret=${fakeRunTok}`);
    localStorage.setItem("secret-key", fakeRunTok);

    const ctx = collectPageContext({
      view: "board",
      style: "atelier",
      theme: "light",
      mode: "light",
      language: "zh-CN",
    });
    expect(ctx.pathname).toBe("/tasks/tsk_1");
    expect(sanitizePathname("/foo`bar\n?a=1#b=2")).toBe("/foobar");
    expect(sanitizePathname(`/x/%3D${fakeDeskTok}`)).toBe("/x/%3D[REDACTED]");
    expect(redactSecrets(`leak ${fakeRunTok} and ${fakeDeskTok} and ${fakeBearer} and ${fakeJwt}`)).toBe("leak [REDACTED] and [REDACTED] and Bearer [REDACTED] and [REDACTED]");

    const desc = buildSelfBootstrapDescription({
      note: `Fix spacing near ${fakeRunTok}`,
      page: ctx,
      target: null,
      language: "en",
    });
    expect(desc).not.toContain(fakeRunTok);
    expect(desc).not.toContain(fakeDeskTok);
    expect(desc).toContain("[REDACTED]");
  });

  it("hard-rejects sensitive subtrees and extracts only whitelisted structural metadata", () => {
    const pw = document.createElement("input");
    pw.type = "password";
    pw.value = "top-secret-pw";
    document.body.append(pw);
    expect(isSensitiveOrIgnoredElement(pw)).toBe(true);
    expect(describePickedElement(pw)).toBeNull();

    const sensitiveWrap = document.createElement("div");
    sensitiveWrap.setAttribute("data-sensitive", "true");
    const child = document.createElement("span");
    child.textContent = "Private info";
    sensitiveWrap.append(child);
    document.body.append(sensitiveWrap);
    expect(describePickedElement(child)).toBeNull();

    const tokenBox = document.createElement("code");
    tokenBox.className = "token-secret";
    document.body.append(tokenBox);
    expect(describePickedElement(tokenBox)).toBeNull();

    const realSecret = document.createElement("pre");
    realSecret.className = "secret";
    document.body.append(realSecret);
    expect(describePickedElement(realSecret)).toBeNull();

    const shareSecret = document.createElement("div");
    shareSecret.setAttribute("data-share-secret", "1");
    const shareChild = document.createElement("span");
    shareSecret.append(shareChild);
    document.body.append(shareSecret);
    expect(describePickedElement(shareChild)).toBeNull();

    // ShadowRoot descendant of sensitive host must also be rejected
    const shadowHost = document.createElement("div");
    shadowHost.setAttribute("data-sensitive", "true");
    const shadow = shadowHost.attachShadow({ mode: "open" });
    const shadowBtn = document.createElement("button");
    shadow.append(shadowBtn);
    document.body.append(shadowHost);
    expect(describePickedElement(shadowBtn)).toBeNull();

    const otp = document.createElement("input");
    otp.setAttribute("autocomplete", "one-time-code");
    document.body.append(otp);
    expect(describePickedElement(otp)).toBeNull();

    // Non-sensitive card with mixed whitelisted and non-whitelisted attributes & text
    const section = document.createElement("section");
    section.id = "private-element-id";
    section.className = "band attention-tray token-secret-nope";
    section.setAttribute("role", "region");
    section.setAttribute("data-slot-id", "deck.band");
    section.setAttribute("data-user-email", "private@example.com");
    section.setAttribute("aria-label", "Private Title Should Not Be Collected");
    section.textContent = "Private Body Text Should Never Be Collected";
    document.body.append(section);

    const picked = describePickedElement(section);
    expect(picked).not.toBeNull();
    expect(picked!.tag).toBe("section");
    expect(picked!.role).toBe("region");
    expect(picked!.attrs).toEqual({ "data-slot-id": "deck.band" });
    expect(picked!.classes).toEqual(["band", "attention-tray"]);
    expect(picked!.path).not.toContain("#private-element-id");
    expect(JSON.stringify(picked)).not.toContain("Private Body Text");
    expect(JSON.stringify(picked)).not.toContain("Private Title");
    expect(JSON.stringify(picked)).not.toContain("private@example.com");
  });

  it("matches Cmd+. on Apple and Ctrl+. on non-Apple platforms without hijacking Dvorak Cmd+V", () => {
    expect(isSelfBootstrapModShortcut(new KeyboardEvent("keydown", { key: ".", metaKey: true }), "apple")).toBe(true);
    expect(isSelfBootstrapModShortcut(new KeyboardEvent("keydown", { key: ".", ctrlKey: true }), "apple")).toBe(false);
    expect(isSelfBootstrapModShortcut(new KeyboardEvent("keydown", { key: ".", ctrlKey: true }), "other")).toBe(true);
    expect(isSelfBootstrapModShortcut(new KeyboardEvent("keydown", { key: ".", metaKey: true }), "other")).toBe(false);
    expect(isSelfBootstrapModShortcut(new KeyboardEvent("keydown", { key: "v", code: "Period", metaKey: true }), "apple")).toBe(false);
  });
});

describe("SelfBootstrapSlip lifecycle, picker Escape arbitration & creation", () => {
  it("renders non-modal region, filters archived projects, beats lower capture Escape while picking, and submits safely", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      posted.push({ url, body: init?.body ? JSON.parse(String(init.body)) : {} });
      if (url === "/api/tasks") return Response.json({ task: { id: "tsk_boot_1", title: "Tighten spacing" } }, { status: 201 });
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    function Harness() {
      const model = useSelfBootstrap({
        view: "overview",
        projects: [archivedProj, activeProj],
        dispatchEnabled: true,
        externalModalOpen: false,
      });
      return (
        <LanguageProvider>
          <ThemeProvider>
            <button type="button" data-testid="open-slip" onClick={model.openSlip}>Open</button>
            <SelfBootstrapSlip model={model} />
          </ThemeProvider>
        </LanguageProvider>
      );
    }

    await act(async () => root!.render(<Harness />));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="open-slip"]')!.click());

    const slip = host.querySelector<HTMLElement>(".bootstrap-slip")!;
    expect(slip).not.toBeNull();
    expect(slip.getAttribute("role")).toBe("region");
    expect(slip.getAttribute("aria-modal")).toBeNull();
    expect(isInsideBootstrapSlip(slip.querySelector("textarea"))).toBe(true);

    // Archived project excluded from select
    const options = [...slip.querySelectorAll("select option")].map((o) => o.getAttribute("value"));
    expect(options).toEqual(["prj_active"]);

    // Enter picking mode -> register a competing capture listener after -> Escape cancels picking without bubbling to competing listener
    const pickBtn = slip.querySelector<HTMLButtonElement>(".bootstrap-pick-actions button")!;
    await act(async () => pickBtn.click());
    expect(document.querySelector(".bootstrap-picker-capsule")).not.toBeNull();

    const lowerCaptureCalled = vi.fn();
    window.addEventListener("keydown", lowerCaptureCalled, true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    window.removeEventListener("keydown", lowerCaptureCalled, true);
    expect(lowerCaptureCalled).not.toHaveBeenCalled();
    expect(document.querySelector(".bootstrap-picker-capsule")).toBeNull();
    expect(host.querySelector(".bootstrap-slip")).not.toBeNull();

    // Fill note & submit
    const textarea = host.querySelector<HTMLTextAreaElement>(".bootstrap-note-input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Tighten narrow badge spacing");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitBtn = [...host.querySelectorAll<HTMLButtonElement>(".bootstrap-slip-foot button")].at(-1)!;
    await act(async () => submitBtn.click());

    expect(posted).toHaveLength(1);
    expect(posted[0]!.url).toBe("/api/tasks");
    expect(posted[0]!.body.projectId).toBe("prj_active");
    expect(String(posted[0]!.body.description)).toContain("Tighten narrow badge spacing");
    expect(host.querySelector(".bootstrap-slip")).toBeNull();
  });

  it("B7, B9 & B10: yields to Radix Dialog without aria-modal, locks duplicate create on /start failure, and beats earlier SheetFind Escape listener while picking", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const calls: string[] = [];
    let startCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      if (url === "/api/tasks") return Response.json({ task: { id: "tsk_boot_2", title: "Fix" } }, { status: 201 });
      if (url === "/api/tasks/tsk_boot_2/start") {
        startCalls += 1;
        if (startCalls === 1) return Response.json({ error: "busy" }, { status: 503 });
        return Response.json({ task: { id: "tsk_boot_2" } }, { status: 200 });
      }
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    function Harness() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      const find = useSheetFind({ enabled: true, containerRef });
      const model = useSelfBootstrap({
        view: "board",
        projects: [activeProj],
        dispatchEnabled: true,
        externalModalOpen: false,
      });
      return (
        <LanguageProvider>
          <ThemeProvider>
            <div ref={containerRef}>
              <button type="button" data-testid="open-find" onClick={find.openFind}>Find</button>
              <span data-testid="find-open">{String(find.open)}</span>
              <button type="button" data-testid="open-slip" onClick={model.openSlip}>Open</button>
              <SelfBootstrapSlip model={model} />
            </div>
          </ThemeProvider>
        </LanguageProvider>
      );
    }

    await act(async () => root!.render(<Harness />));
    // B10: Open SheetFind FIRST (registers earlier window capture listener), then open slip & enter picking
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="open-find"]')!.click());
    expect(host.querySelector('[data-testid="find-open"]')?.textContent).toBe("true");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="open-slip"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".bootstrap-pick-actions button")!.click());
    expect(document.querySelector(".bootstrap-picker-capsule")).not.toBeNull();

    // Press Escape -> MUST cancel picking while leaving SheetFind open!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".bootstrap-picker-capsule")).toBeNull();
    expect(host.querySelector(".bootstrap-slip")).not.toBeNull();
    expect(host.querySelector('[data-testid="find-open"]')?.textContent).toBe("true");

    // B7: Mount a Radix-style .dialog-content[role="dialog"] without aria-modal => slip yields
    const radixModal = document.createElement("div");
    radixModal.className = "dialog-content";
    radixModal.setAttribute("role", "dialog");
    await act(async () => {
      document.body.append(radixModal);
      await Promise.resolve();
    });
    expect(host.querySelector(".bootstrap-slip")).toBeNull();
    await act(async () => {
      radixModal.remove();
      await Promise.resolve();
    });
    expect(host.querySelector(".bootstrap-slip")).not.toBeNull();

    // B9: /start failure locks form & submit button to prevent duplicate POST /api/tasks
    const textarea = host.querySelector<HTMLTextAreaElement>(".bootstrap-note-input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Start failure check");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const startCheck = host.querySelector<HTMLInputElement>(".bootstrap-start-check input")!;
    await act(async () => startCheck.click());
    const submitBtn = [...host.querySelectorAll<HTMLButtonElement>(".bootstrap-slip-foot button")].at(-1)!;
    await act(async () => submitBtn.click());

    expect(host.querySelector(".bootstrap-recovery-row")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".bootstrap-note-input")!.disabled).toBe(true);
    expect([...host.querySelectorAll<HTMLButtonElement>(".bootstrap-slip-foot button")].at(-1)!.disabled).toBe(true);

    // Retry only calls /start, never creates a second task
    const retryBtn = host.querySelector<HTMLButtonElement>(".bootstrap-recovery-row button")!;
    await act(async () => retryBtn.click());
    expect(calls.filter((u) => u === "/api/tasks")).toHaveLength(1);
    expect(calls.filter((u) => u === "/api/tasks/tsk_boot_2/start")).toHaveLength(2);
    expect(host.querySelector(".bootstrap-slip")).toBeNull();
  });
});
