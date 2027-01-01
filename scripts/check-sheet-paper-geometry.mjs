import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Browser geometry regression checks:
// 1. 375x812 horizon (en + zh-CN) with two-digit pending count: zero physical overlap + >=44px primary targets.
// 2. Layer 2 paper true 3-row layout (fixed header, one .sheet-scroll, full-width opaque in-flow .sheet-composer-dock).
// 3. Expanded .sheet-fold-body border/padding, human_only/delay no stream/webhook banner, webhook downgrade banner,
//    and >=44px touch targets under <=960px / coarse pointer.
const [url, passphraseFile, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && passphraseFile && playwrightModule,
  "Usage: node scripts/check-sheet-paper-geometry.mjs <loopback URL> <passphrase file> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
const { chromium } = await import(path.resolve(playwrightModule, "index.mjs"));
const passphrase = (await readFile(passphraseFile, "utf8")).trim();

const now = "2026-12-31T10:00:00.000Z";

function makeInboxItems(count) {
  return Array.from({ length: count }, (_, index) => ({
    taskId: `tsk_pending_${index}`,
    title: `Pending item ${index + 1}`,
    projectName: "Folio",
    status: "blocked",
    priority: "none",
    reason: "permission",
    detail: "Waiting",
    updatedAt: now,
    stageKind: "agent",
    stageName: "Build",
    workflowState: "blocked",
    waitingSince: now,
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "Paseo" },
  }));
}

function makeTaskDetailFixture(mode) {
  const isHuman = mode === "human_only";
  const isDelay = mode === "delay";
  const isWebhook = mode === "webhook";
  const activeStageKind = isHuman ? "human_only" : isDelay ? "delay" : "agent";
  const activeRunId = "run_active";
  return {
    task: {
      id: `tsk_${mode}`, projectId: "prj_1", projectName: "Folio", title: `Geometry probe (${mode})`, description: "",
      status: "in_progress", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner",
      ownerAgentKey: null, reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt: now, updatedAt: now,
      templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
      currentStageId: "stg_active", currentRunId: activeRunId, workflowState: isHuman ? "waiting_human" : "running",
      completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
      externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
      worktreeEnabled: null, worktreeBase: null,
    },
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [
      { id: "stg_done", taskId: `tsk_${mode}`, sourceStageId: null, position: 0, name: "Design", kind: "agent", status: "delivered",
        promptTemplate: "", connectionId: "con_1", cwd: "/work", provider: null, modeId: null, thinkingOptionId: null,
        modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: null, waitUntil: null, waitUntilTime: null,
        waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
        allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], createdAt: now, updatedAt: now },
      { id: "stg_active", taskId: `tsk_${mode}`, sourceStageId: null, position: 1, name: mode, kind: activeStageKind, status: "active",
        promptTemplate: "", connectionId: isWebhook ? "con_wh" : "con_1", cwd: "/work", provider: null, modeId: null, thinkingOptionId: null,
        modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: isDelay ? 60 : null, waitUntil: null, waitUntilTime: null,
        waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
        allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], createdAt: now, updatedAt: now },
    ],
    runs: [
      { id: "run_done", taskId: `tsk_${mode}`, taskStageId: "stg_done", attempt: 1, kind: "agent", status: "succeeded",
        driverType: "paseo", capabilities: { interactiveChat: true, worktree: true, workspaceFiles: true, terminal: true, toolPermissions: true },
        connectionId: "con_1", paseoAgentId: "agt_done", paseoEndpointGeneration: 4, paseoAgentTitle: "Designer", provider: "demo/model",
        candidateIndex: 0, fallbackHistory: [], cwd: "/work", wakeAt: null, deliverySummary: "Delivered summary line", deliveredBy: "agent",
        lastMessage: "Done", error: null, startedAt: now, finishedAt: now, updatedAt: now, spawnNonce: "n1", unreconciled: false,
        autoRejectParked: false, paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null,
        timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0 },
      { id: activeRunId, taskId: `tsk_${mode}`, taskStageId: "stg_active", attempt: 1, kind: activeStageKind,
        status: isHuman ? "waiting_human" : "running",
        // Intentionally leave default paseo metadata on non-agent runs to guard against present.ts defaults.
        driverType: isWebhook ? "webhook" : "paseo",
        capabilities: isWebhook
          ? { interactiveChat: false, worktree: false, workspaceFiles: false, terminal: false, toolPermissions: false }
          : { interactiveChat: true, worktree: true, workspaceFiles: true, terminal: true, toolPermissions: true },
        connectionId: isWebhook ? "con_wh" : isHuman || isDelay ? null : "con_1",
        paseoAgentId: isWebhook || isHuman || isDelay ? null : "agt_active",
        paseoEndpointGeneration: isWebhook || isHuman || isDelay ? null : 4,
        paseoAgentTitle: "Builder", provider: "demo/model", candidateIndex: 0, fallbackHistory: [], cwd: "/work",
        wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: now, finishedAt: null,
        updatedAt: now, spawnNonce: "n2", unreconciled: false, autoRejectParked: false, paseoUnreachableAt: null,
        paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null, timeoutSnoozedUntil: null,
        timeoutEscalationCount: 0 },
    ],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
  };
}

async function login(page, lang) {
  await page.goto(base.href);
  await page.getByLabel(/^(Local passphrase|本机口令)$/).fill(passphrase);
  await page.getByRole("button", { name: /^(Enter Folio|进入 Folio)$/ }).click();
  await page.locator(".horizon").waitFor({ state: "visible" });
  await page.locator(".hz-manage").click();
  await page.locator(".manage-utilities .language-select").selectOption(lang);
  await page.keyboard.press("Escape");
  await page.locator(".manage-pop").waitFor({ state: "detached" });
  assert.equal(await page.locator("html").getAttribute("lang"), lang);
}

await test("horizon 375x812 en+zh with two-digit pending has zero overlap and 44px targets", async (t) => {
  const browser = await chromium.launch();
  try {
    for (const lang of ["en", "zh-CN"]) {
      await t.test(`375x812 ${lang} pending=12`, async () => {
        const context = await browser.newContext({ viewport: { width: 375, height: 812 }, locale: lang, hasTouch: true });
        try {
          const page = await context.newPage();
          await page.route("**/api/inbox", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ items: makeInboxItems(12) }) }));
          await login(page, lang);
          await page.locator(".horizon .triage-alert").waitFor({ state: "visible" });
          const report = await page.locator(".horizon").evaluate((horizon) => {
            const doc = horizon.ownerDocument;
            const view = doc.defaultView;
            const bar = horizon.getBoundingClientRect();
            const items = [...horizon.querySelectorAll(".hz-brand, .hz-nav-deck, .hz-nav-tasks, .triage-alert, .hz-search, .appearance-trigger, .hz-manage")]
              .map((el) => ({ label: el.getAttribute("aria-label") || el.className, r: el.getBoundingClientRect() }));
            const issues = [];
            for (const item of items) {
              if (item.r.width < 44 || item.r.height < 44) issues.push(`target:${item.label}:${item.r.width.toFixed(1)}x${item.r.height.toFixed(1)}`);
              if (item.r.left < bar.left - 0.5 || item.r.right > bar.right + 0.5) issues.push(`clip:${item.label}:${item.r.left.toFixed(1)}..${item.r.right.toFixed(1)}`);
            }
            for (let i = 0; i < items.length; i++) {
              for (let j = i + 1; j < items.length; j++) {
                const a = items[i], b = items[j];
                const sep = a.r.right <= b.r.left + 0.5 || b.r.right <= a.r.left + 0.5 || a.r.bottom <= b.r.top + 0.5 || b.r.bottom <= a.r.top + 0.5;
                if (!sep) issues.push(`overlap:${a.label}[${a.r.left.toFixed(1)},${a.r.right.toFixed(1)}]x${b.label}[${b.r.left.toFixed(1)},${b.r.right.toFixed(1)}]`);
              }
            }
            return {
              issues,
              count: items.length,
              overflow: doc.documentElement.scrollWidth > view.innerWidth,
              num: horizon.querySelector(".hz-pending-num")?.textContent ?? "",
            };
          });
          assert.equal(report.count, 7);
          assert.equal(report.num, "12");
          assert.equal(report.overflow, false, `${lang}: no horizontal overflow at 375px`);
          assert.deepEqual(report.issues, [], `${lang}: 375px horizon geometry issues`);
          if (screenshots) await page.screenshot({ path: path.join(screenshots, `horizon-375-${lang}-12pending.png`) });
          await page.locator(".appearance-trigger").click();
          const appearance = page.locator(".appearance-popover");
          await appearance.waitFor();
          const anchor = await appearance.evaluate((panel) => ({
            top: panel.getBoundingClientRect().top,
            horizonBottom: panel.ownerDocument.querySelector(".horizon").getBoundingClientRect().bottom,
          }));
          assert.ok(anchor.top >= anchor.horizonBottom, `${lang}: appearance stays below the horizon with the demo banner`);
          if (screenshots) await page.screenshot({ path: path.join(screenshots, `appearance-375-${lang}.png`), animations: "disabled" });
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});

await test("paper 3-row geometry, fold body styling, banner guards, and coarse 44px targets", async (t) => {
  const browser = await chromium.launch();
  try {
    for (const [width, height, touch] of [[1440, 900, false], [375, 812, true]]) {
      for (const mode of ["paseo", "webhook", "human_only", "delay"]) {
        await t.test(`${width}x${height} ${mode}`, async () => {
          const context = await browser.newContext({ viewport: { width, height }, locale: "zh-CN", hasTouch: touch, reducedMotion: "reduce" });
          try {
            const page = await context.newPage();
            const fixture = makeTaskDetailFixture(mode);
            await page.route(`**/api/tasks/tsk_${mode}`, (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture) }));
            await page.route(`**/api/tasks/tsk_${mode}/runs/*/timeline*`, (route) => route.fulfill({
              contentType: "application/json",
              body: JSON.stringify({
                available: true, connectionId: "con_1", endpointGeneration: 4, agentId: mode === "paseo" ? "agt_active" : "agt_done",
                epoch: "ep_1", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
                startCursor: { epoch: "ep_1", seq: 1 }, endCursor: { epoch: "ep_1", seq: 1 },
                hasOlder: false, hasNewer: false, gap: false, staleCursor: false, reset: false, retirements: [],
                entries: [{ seq: 1, startSeq: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], turnId: "t1", kind: "assistant", text: "Hello timeline", timestamp: now }],
              }),
            }));
            await login(page, "zh-CN");
            await page.goto(new URL(`/tasks/tsk_${mode}`, base).href);
            await page.locator(".detail.sheet-paper").waitFor({ state: "visible" });
            await page.locator(".sheet-composer-dock .comment-composer").waitFor({ state: "visible" });
            await page.locator(".stage-fold-btn").first().click();
            await page.locator(".sheet-fold-body").first().waitFor({ state: "visible" });

            const result = await page.locator(".detail.sheet-paper").evaluate((paper, currentMode) => {
              const doc = paper.ownerDocument;
              const view = doc.defaultView;
              const header = paper.querySelector(":scope > header.task-detail-heading");
              const scroll = paper.querySelector(":scope > .sheet-scroll");
              const dock = paper.querySelector(":scope > .sheet-composer-dock");
              const form = dock.querySelector(".comment-composer");
              const foldBody = paper.querySelector(".sheet-fold-body");
              const banner = paper.querySelector(".active-stage-banner");
              const hr = header.getBoundingClientRect();
              const sr = scroll.getBoundingClientRect();
              const dr = dock.getBoundingClientRect();
              const dockStyle = view.getComputedStyle(dock);
              const formStyle = view.getComputedStyle(form);
              const foldStyle = view.getComputedStyle(foldBody);
              const nestedScrolls = [...scroll.querySelectorAll("*")].filter((el) => {
                if (el.closest(".sheet-stage-strip, .task-detail-tabs, .comment-composer-tray-slot")) return false;
                const s = view.getComputedStyle(el);
                return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2;
              }).map((el) => el.className);
              const touchChecks = [...paper.querySelectorAll(".stage-fold-btn, .sheet-target-capsule, .sheet-note-tool-btn, .sheet-compat-btn, .sheet-stage-strip .stage-pill, .sheet-workflow-jump, .active-stage-banner .ui-button")]
                .map((el) => ({ cls: el.className, h: el.getBoundingClientRect().height }));
              return {
                headerBottom: hr.bottom, scrollTop: sr.top, scrollBottom: sr.bottom, dockTop: dr.top,
                dockWidth: dr.width, viewportWidth: view.innerWidth,
                dockHeight: dr.height, dockPos: dockStyle.position, formPos: formStyle.position,
                dockBg: dockStyle.backgroundColor,
                foldBorderTop: parseFloat(foldStyle.borderTopWidth),
                foldPadTop: parseFloat(foldStyle.paddingTop),
                foldPadLeft: parseFloat(foldStyle.paddingLeft),
                hasBanner: Boolean(banner),
                bannerText: banner?.textContent ?? "",
                nestedScrolls,
                touchChecks,
                overflow: doc.documentElement.scrollWidth > view.innerWidth,
                mode: currentMode,
              };
            }, mode);

            assert.equal(result.overflow, false, `${mode}: no horizontal overflow`);
            assert.ok(result.headerBottom <= result.scrollTop + 1, `${mode}: header sits above scroll`);
            assert.ok(result.scrollBottom <= result.dockTop + 1, `${mode}: scroll sits above dock`);
            assert.ok(Math.abs(result.dockWidth - result.viewportWidth) <= 1, `${mode}: dock spans full width`);
            assert.notEqual(result.dockPos, "fixed", `${mode}: dock is in-flow`);
            assert.notEqual(result.formPos, "fixed", `${mode}: composer form is in-flow`);
            assert.notEqual(result.dockBg, "rgba(0, 0, 0, 0)", `${mode}: dock background is opaque`);
            assert.ok(result.dockHeight <= (touch ? 260 : 160), `${mode}: composer dock stays compact (${result.dockHeight}px)`);
            assert.deepEqual(result.nestedScrolls, [], `${mode}: no nested vertical scrollbars`);
            assert.ok(result.foldBorderTop >= 1 && result.foldPadTop >= 8 && result.foldPadLeft >= 8, `${mode}: .sheet-fold-body styled`);

            if (mode === "human_only" || mode === "delay") {
              assert.equal(result.hasBanner, false, `${mode}: no stream or webhook banner`);
            } else if (mode === "webhook") {
              assert.equal(result.hasBanner, true, "webhook: banner visible");
              assert.match(result.bannerText, /Webhook/, "webhook: downgrade text visible");
            }
            if (touch) {
              for (const check of result.touchChecks) {
                assert.ok(check.h >= 44, `${mode}: ${check.cls} height ${check.h}px >= 44px`);
              }
            }
            if (screenshots && (mode === "paseo" || mode === "webhook")) {
              await page.screenshot({ path: path.join(screenshots, `sheet-${width}-${mode}.png`) });
            }
          } finally {
            await context.close();
          }
        });
      }
    }
  } finally {
    await browser.close();
  }
});

await test("375x812 narrow inbox header, appearance popover, manage popover, and modal dialog stack cleanly above horizon", async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, locale: "zh-CN", hasTouch: true, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      await login(page, "zh-CN");
      // Simulate production layout (no demo banner) so .horizon sits at y=0..44 directly over .inbox-chrome.
      await page.addStyleTag({ content: ".demo-banner { display: none !important; }" });
      await page.locator(".attention-card .row-link").nth(1).waitFor({ state: "visible" });
      await page.locator(".attention-card .row-link").nth(1).click();
      await page.locator(".inbox-workspace[data-open='true']:not([data-wide='true']) .inbox-detail .inbox-chrome").waitFor({ state: "visible" });
      const inboxCheck = await page.locator(".inbox-detail").evaluate((detail) => {
        const doc = detail.ownerDocument;
        const view = doc.defaultView;
        const horizon = doc.querySelector(".horizon");
        const chrome = detail.querySelector(".inbox-chrome");
        const horizonZ = Number(view.getComputedStyle(horizon).zIndex || 0);
        const detailZ = Number(view.getComputedStyle(detail).zIndex || 0);
        const buttons = [...chrome.querySelectorAll("button")].filter((btn) => {
          const r = btn.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && view.getComputedStyle(btn).display !== "none" && view.getComputedStyle(btn).visibility !== "hidden";
        });
        const blocked = [];
        for (const btn of buttons) {
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const topEl = doc.elementFromPoint(cx, cy);
          if (!topEl || (topEl !== btn && !btn.contains(topEl))) {
            blocked.push({ label: btn.getAttribute("aria-label") || btn.textContent?.trim(), hit: topEl?.className || topEl?.tagName || "null", cy });
          }
        }
        return { horizonZ, detailZ, buttonCount: buttons.length, blocked };
      });
      assert.ok(inboxCheck.horizonZ < inboxCheck.detailZ, `horizon z-index (${inboxCheck.horizonZ}) must be below inbox-detail (${inboxCheck.detailZ})`);
      assert.ok(inboxCheck.buttonCount >= 3, `expected at least 3 visible inbox-chrome buttons, got ${inboxCheck.buttonCount}`);
      assert.deepEqual(inboxCheck.blocked, [], "375px inbox-chrome buttons must not be occluded by .horizon");
      if (screenshots) await page.screenshot({ path: path.join(screenshots, "inbox-375-prod-header.png") });

      // Close narrow inbox and confirm Manage popover, Appearance popover, and modal dialog all sit cleanly above horizon/content.
      await page.locator(".inbox-detail .inbox-chrome button").first().click();
      await page.locator(".inbox-detail").waitFor({ state: "detached" });

      await page.locator(".hz-manage").click();
      const managePop = page.locator(".hz-popover.manage-pop");
      await managePop.waitFor({ state: "visible" });
      const manageHit = await managePop.evaluate((el) => {
        const doc = el.ownerDocument;
        const r = el.getBoundingClientRect();
        const hit = doc.elementFromPoint(r.left + r.width / 2, r.top + 24);
        return Boolean(hit && (hit === el || el.contains(hit)));
      });
      assert.equal(manageHit, true, "Manage popover must receive pointer hits above page content");
      await page.keyboard.press("Escape");
      await managePop.waitFor({ state: "detached" });

      await page.locator(".appearance-trigger").click();
      const appearance = page.locator(".appearance-popover");
      await appearance.waitFor({ state: "visible" });
      const appearanceHit = await appearance.evaluate((el) => {
        const doc = el.ownerDocument;
        const view = doc.defaultView;
        const r = el.getBoundingClientRect();
        const hit = doc.elementFromPoint(r.left + r.width / 2, r.top + 24);
        const horizonZ = Number(view.getComputedStyle(doc.querySelector(".horizon")).zIndex || 0);
        const popZ = Number(view.getComputedStyle(el).zIndex || 0);
        return {
          hit: Boolean(hit && (hit === el || el.contains(hit))),
          hitTag: hit?.className || hit?.tagName || "null",
          rect: { top: r.top, left: r.left, w: r.width, h: r.height },
          aboveHorizon: popZ > horizonZ,
          popZ,
          horizonZ,
        };
      });
      assert.equal(appearanceHit.hit, true, `Appearance popover must receive pointer hits: ${JSON.stringify(appearanceHit)}`);
      assert.equal(appearanceHit.aboveHorizon, true, "Appearance popover z-index must exceed .horizon");
      await page.keyboard.press("Escape");
      await appearance.waitFor({ state: "detached" });

      // Open keyboard shortcuts dialog via Manage to verify Radix modal overlay sits above .horizon.
      await page.locator(".hz-manage").click();
      await page.locator(".manage-pop .manage-utility-actions button").first().click();
      const dialog = page.locator(".dialog-content");
      await dialog.waitFor({ state: "visible" });
      const dialogCheck = await dialog.evaluate((el) => {
        const doc = el.ownerDocument;
        const view = doc.defaultView;
        const horizon = doc.querySelector(".horizon");
        const hr = horizon.getBoundingClientRect();
        const hitOverHorizon = doc.elementFromPoint(hr.left + 20, hr.top + hr.height / 2);
        return {
          horizonCovered: Boolean(hitOverHorizon && !horizon.contains(hitOverHorizon)),
          dialogZ: Number(view.getComputedStyle(el).zIndex || 0),
          horizonZ: Number(view.getComputedStyle(horizon).zIndex || 0),
        };
      });
      assert.equal(dialogCheck.horizonCovered, true, "modal overlay must cover .horizon");
      assert.ok(dialogCheck.dialogZ > dialogCheck.horizonZ, "dialog z-index must exceed .horizon");
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
