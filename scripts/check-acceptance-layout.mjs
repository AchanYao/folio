import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

const [url, dataDir, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && dataDir && playwrightModule, "Usage: node scripts/check-acceptance-layout.mjs <loopback URL> <preview data> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.ok(base.protocol === "http:" && base.hostname === "127.0.0.1" && base.port, "Use an isolated loopback preview");
const { chromium } = await import(path.resolve(playwrightModule, "index.mjs"));
const fixtures = JSON.parse(await readFile(path.join(dataDir, "acceptance-preview.json"), "utf8"));
const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
const original = "原文そのまま · Verify the production build";
const language = /^(Language|界面语言)$/;
const theme = /^(Switch to (dark|light) mode|切换到(深色|明亮)模式)$/;
const evidence = /^(Acceptance evidence|验收证据包)$/;
const notProvided = /Not provided:|未提供：/;

const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHROME_CHANNEL } : {});
try {
  async function visit(page, item) {
    await page.goto(new URL(`/tasks/${item.id}`, base).href);
    await page.getByRole("heading", { name: item.title, exact: true }).waitFor();
    await page.getByRole("heading", { name: evidence }).waitFor();
  }
  async function session(width, height) {
    const context = await browser.newContext({ baseURL: base.href, viewport: { width, height }, locale: "en", colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    await page.goto(new URL(`/tasks/${fixtures.full.id}`, base).href);
    await page.getByLabel(/^(Local passphrase|本机口令)$/).fill(passphrase);
    await page.getByRole("button", { name: /^(Enter Folio|进入 Folio)$/ }).click();
    await page.getByRole("heading", { name: evidence }).waitFor();
    return { page, context };
  }

  await test("production detail has no overflow in 20 viewport, language and theme combinations", async (t) => {
    for (const [width, height] of [[1920, 1080], [1280, 800], [768, 844], [390, 844], [375, 844]]) {
      await t.test(`${width}×${height}`, async () => {
        const { page, context } = await session(width, height);
        try {
          for (const lang of ["en", "zh-CN"]) {
            await page.getByLabel(language).selectOption(lang);
            for (const mode of ["light", "dark"]) {
              if (await page.locator("html").getAttribute("data-theme") !== mode) await page.getByRole("button", { name: theme }).click();
              assert.equal(await page.locator("html").getAttribute("data-theme"), mode);
              assert.equal(await page.locator("html").getAttribute("lang"), lang);
              await page.getByRole("heading", { name: lang === "en" ? "Acceptance evidence" : "验收证据包", exact: true }).waitFor();
              await page.getByRole("heading", { name: lang === "en" ? "Acceptance checklist" : "逐条验收核对清单", exact: true }).waitFor();
              await page.getByText(lang === "en" ? "Coverage: Met" : "覆盖参考：已满足", { exact: true }).first().waitFor();
              await page.getByRole("checkbox", { name: new RegExp(original) }).waitFor();
              assert.ok(await page.getByRole("button", { name: lang === "en" ? "Accept" : "验收通过", exact: true }).isEnabled());
              if (screenshots && (width === 1920 || width === 375)) {
                await page.getByRole("heading", { name: fixtures.full.title, exact: true }).scrollIntoViewIfNeeded();
                await page.screenshot({ path: path.join(screenshots, `decision-${width}-${lang}-${mode}.png`) });
              }
              const details = page.locator(".evidence-row details").first();
              if (await details.getAttribute("open") === null) await details.locator("summary").click();
              const geometry = await page.locator(".evidence-pack").evaluate((panel) => {
                const doc = panel.ownerDocument;
                const checklist = doc.querySelector(".acceptance-checklist");
                return { viewport: doc.defaultView.innerWidth, root: doc.documentElement.clientWidth, page: doc.documentElement.scrollWidth,
                  panel: panel.clientWidth, evidence: panel.scrollWidth, checklist: checklist.scrollWidth, checklistWidth: checklist.clientWidth };
              });
              assert.equal(geometry.viewport, width);
              assert.equal(geometry.page, geometry.root, JSON.stringify(geometry));
              assert.equal(geometry.panel, geometry.evidence, JSON.stringify(geometry));
              assert.equal(geometry.checklist, geometry.checklistWidth, JSON.stringify(geometry));
              if (screenshots && (width === 1920 || width === 375)) {
                await page.screenshot({ path: path.join(screenshots, `acceptance-${width}-${lang}-${mode}.png`), fullPage: true });
              }
            }
          }
        } finally { await context.close(); }
      });
    }
  });

  await test("check persists and undoes by keyboard; history, attachments, closed and soft decisions work", async () => {
    const { page, context } = await session(390, 844);
    try {
      await page.getByLabel(language).selectOption("en");
      const pack = page.getByRole("region", { name: evidence });
      const step = page.getByRole("checkbox", { name: new RegExp(original) });
      assert.equal(await step.isChecked(), false, "evidence coverage never checks the box");
      await step.focus();
      await page.keyboard.press("Space");
      await page.locator('.acceptance-checklist[aria-busy="false"] input:checked').waitFor();
      await page.reload();
      assert.equal(await step.isChecked(), true);
      await step.focus();
      await page.keyboard.press("Enter");
      await page.locator('.acceptance-checklist[aria-busy="false"] input:not(:checked)').first().waitFor();
      assert.equal(await step.isChecked(), false);
      const link = page.getByRole("link", { name: "Preview artifact", exact: true });
      assert.equal(await link.getAttribute("href"), "https://example.com/report");
      const waiting = page.waitForEvent("download");
      await page.getByRole("link", { name: "preview-report.txt", exact: true }).click();
      const download = await waiting;
      assert.equal(download.suggestedFilename(), "preview-report.txt");
      assert.equal(await download.failure(), null);
      await page.getByRole("button", { name: "Accept", exact: true }).click();
      await page.getByRole("button", { name: "Accept", exact: true }).waitFor({ state: "hidden" });
      assert.equal((await (await page.request.get(`/api/tasks/${fixtures.full.id}`)).json()).task.status, "done");

      await visit(page, fixtures.history);
      await pack.getByText("Current round note", { exact: true }).waitFor();
      const old = pack.getByText("Historical passing result", { exact: true });
      assert.equal(await old.isVisible(), false);
      await page.getByText("Historical evidence (1)", { exact: true }).click();
      await old.waitFor();
      await visit(page, fixtures.partial);
      await pack.getByText("Partial evidence only", { exact: true }).waitFor();
      await page.locator(".evidence-pack").getByText(notProvided).waitFor();
      await visit(page, fixtures.closed);
      assert.ok(await step.isDisabled());
      await visit(page, fixtures.empty);
      await page.getByText(/No structured evidence provided/).waitFor();
      await step.click();
      await page.locator('.acceptance-checklist[aria-busy="false"] input:checked').waitFor();
      page.once("dialog", (dialog) => void dialog.accept("Still needs offline review"));
      await page.getByRole("button", { name: "Return for changes", exact: true }).click();
      await page.getByRole("button", { name: "Return for changes", exact: true }).waitFor({ state: "hidden" });
      const returned = await (await page.request.get(`/api/tasks/${fixtures.empty.id}`)).json();
      assert.equal(returned.task.status, "in_progress");
      assert.equal(returned.acceptanceChecklist[0].checked, false);

      await visit(page, fixtures.human);
      await pack.getByText("Human stage can still be approved with this reminder", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Accept", exact: true }).click();
      await page.getByRole("button", { name: "Accept", exact: true }).waitFor({ state: "hidden" });
      assert.equal((await (await page.request.get(`/api/tasks/${fixtures.human.id}`)).json()).task.status, "done");
    } finally { await context.close(); }
  });

  for (const [kind, fixture] of [["plain", fixtures.plainRace], ["staged", fixtures.stagedRace]]) {
    await test(`a delayed check in one tab cannot cross a ${kind} send-back in another`, async () => {
      const { page: oldTab, context } = await session(375, 844);
      try {
        await oldTab.getByLabel(language).selectOption("en");
        await visit(oldTab, fixture);
        const newTab = await context.newPage();
        newTab.setDefaultTimeout(7500);
        await visit(newTab, fixture);
        const checkbox = oldTab.getByRole("checkbox", { name: new RegExp(original) });
        const isCheck = (request) => request.method() === "PUT" && request.url().includes(`/api/tasks/${fixture.id}/acceptance-checks/`);
        let resume;
        const delayed = new Promise((resolve) => { resume = resolve; });
        const match = `**/api/tasks/${fixture.id}/acceptance-checks/*`;
        await oldTab.route(match, async (route) => { await delayed; await route.continue(); }, { times: 1 });
        try {
          const waiting = oldTab.waitForRequest(isCheck);
          await checkbox.click();
          await waiting;
          const reject = newTab.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/reject"));
          if (kind === "staged") {
            await newTab.getByRole("button", { name: "Send back", exact: true }).click();
            await newTab.getByLabel("Send-back reason").fill("Review the current round again");
            await newTab.getByRole("button", { name: "Confirm send-back", exact: true }).click();
          } else {
            newTab.once("dialog", (dialog) => void dialog.accept("Review the current round again"));
            await newTab.getByRole("button", { name: "Return for changes", exact: true }).click();
          }
          assert.equal((await reject).status(), 200);
          const pending = oldTab.waitForResponse((response) => isCheck(response.request()));
          const refresh = oldTab.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === `/api/tasks/${fixture.id}`);
          resume();
          const stale = await pending;
          assert.equal(stale.status(), 409);
          assert.equal((await stale.json()).error.code, "stale_acceptance_checklist");
          const refreshed = await (await refresh).json();
          assert.ok(refreshed.acceptanceChecklist.every((item) => !item.checked));
          await oldTab.getByRole("status").filter({ hasText: "The acceptance checklist has changed." }).waitFor();
          if (screenshots) await oldTab.screenshot({ path: path.join(screenshots, `conflict-375-${kind}.png`) });
          const saved = oldTab.waitForResponse((response) => isCheck(response.request()));
          await checkbox.click();
          assert.equal((await saved).status(), 200);
          await oldTab.locator('.acceptance-checklist[aria-busy="false"] input:checked').waitFor();
        } finally { resume(); }
      } finally { await context.close(); }
    });
  }

  await test("editing the first duplicate never makes the last duplicate appear to pass", async () => {
    const { page, context } = await session(375, 844);
    try {
      await page.getByLabel(language).selectOption("en");
      await visit(page, fixtures.duplicates);
      const items = page.locator(".acceptance-checklist li");
      const refs = page.locator(".evidence-refs li");
      assert.deepEqual(await items.locator(".chip").allTextContents(), ["Coverage: Met", "Coverage: Unmet"]);
      await items.nth(2).getByRole("checkbox").click();
      await items.nth(2).locator("input:checked").waitFor();
      await page.getByRole("tab", { name: "Properties", exact: true }).click();
      await page.getByRole("button", { name: "Edit properties" }).click();
      await page.locator('textarea[name="acceptanceCriteria"]').fill("Deploy it\nUnchanged anchor\nShip it");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByRole("checkbox", { name: "1. Deploy it", exact: true }).waitFor();
      assert.equal(await items.nth(0).locator(".chip").count(), 0);
      assert.equal(await items.nth(2).locator(".chip").textContent(), "Coverage: Unmet");
      assert.ok(await items.nth(2).getByRole("checkbox").isChecked());
      assert.deepEqual(await refs.allTextContents(), [
        "Submitted for item 1 (not counted toward current coverage) · Coverage: Met · First passed",
        "3. Ship it · Coverage: Unmet · Third failed",
      ]);
      if (screenshots) {
        await refs.last().scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(screenshots, "duplicate-375-en-light.png") });
      }
      await page.getByLabel(language).selectOption("zh-CN");
      assert.deepEqual(await refs.allTextContents(), [
        "提交时第 1 条（不计入当前覆盖） · 覆盖参考：已满足 · First passed",
        "3. Ship it · 覆盖参考：未满足 · Third failed",
      ]);
      await page.getByRole("button", { name: "验收通过", exact: true }).click();
      await page.getByRole("button", { name: "验收通过", exact: true }).waitFor({ state: "hidden" });
      assert.equal((await (await page.request.get(`/api/tasks/${fixtures.duplicates.id}`)).json()).task.status, "done");
    } finally { await context.close(); }
  });
} finally { await browser.close(); }
