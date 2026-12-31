import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against an isolated production preview with DESK_DEMO=1.
// Covers the horizon shell: global command search, Manage popover utilities, language switching,
// and the single Appearance trigger at desktop and touch widths.
const [url, passphraseFile, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && passphraseFile && playwrightModule,
  "Usage: node scripts/check-topbar-search-popover.mjs <loopback URL> <passphrase file> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
const { chromium, webkit } = await import(path.resolve(playwrightModule, "index.mjs"));
const passphrase = (await readFile(passphraseFile, "utf8")).trim();
const repo = "https://github.com/AchanYao/folio";
const taskTitle = "核对空状态是否会假装有代理在线";
const noMatch = { en: "No matching tasks", "zh-CN": "没有匹配的任务" };
const language = /^(Language|界面语言)$/;
const utilityControls = ".manage-utilities .language-select, .manage-utilities .shortcuts-trigger, .manage-utilities .github-link, .manage-utilities .sign-out";

async function hitTargets(page, selector, state) {
  return page.locator(selector).evaluateAll((controls, label) => controls.map((control) => {
    const rect = control.getBoundingClientRect();
    const target = control.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return {
      control: control.getAttribute("aria-label") || control.textContent?.trim() || label,
      reachable: control.contains(target),
      width: rect.width,
      height: rect.height,
      hit: target?.className,
    };
  }), state);
}

async function assertNoOverflow(page, state) {
  assert.equal(await page.locator("html").evaluate((root) => root.scrollWidth <= root.ownerDocument.defaultView.innerWidth), true, `${state}: no horizontal overflow`);
}

async function assertHorizon(page, touch, state) {
  assert.equal(await page.locator(".rail, .topbar, .rail-footer, .sidebar-toggle").count(), 0, `${state}: rail and top bar are gone`);
  const horizonControls = ".hz-nav-deck, .hz-nav-tasks, .hz-search, .appearance-trigger, .hz-manage";
  const hits = await hitTargets(page, horizonControls, state);
  assert.equal(hits.length, 5, `${state}: horizon keeps deck, tasks, search, appearance and Manage`);
  assert.deepEqual(hits.filter(({ reachable }) => !reachable), [], `${state}: search or popovers must not cover horizon controls`);
  if (touch) {
    for (const hit of hits) {
      assert.ok(hit.width >= 44 && hit.height >= 44, `${state}: ${hit.control} target ${hit.width}×${hit.height} must be at least 44px`);
    }
  }
  assert.equal(await page.locator(".horizon .appearance-trigger").count(), 1, `${state}: appearance trigger mounts once in the horizon`);
  assert.equal(await page.locator(".horizon .language-select, .horizon .github-link, .horizon .sign-out").count(), 0, `${state}: utilities stay out of the horizon`);
  const overlaps = await page.locator(".horizon").evaluate((horizon) => {
    const view = horizon.ownerDocument.defaultView;
    const bar = horizon.getBoundingClientRect();
    const items = [...horizon.querySelectorAll(".hz-brand, .hz-nav-deck, .hz-nav-tasks, .triage-alert, .hz-zero, .hz-search, .appearance-trigger, .hz-manage")]
      .filter((el) => {
        const style = view.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && r.width > 0 && r.height > 0;
      })
      .map((el) => ({ label: el.getAttribute("aria-label") || el.className, r: el.getBoundingClientRect() }));
    const issues = [];
    for (const item of items) {
      if (item.r.left < bar.left - 0.5 || item.r.right > bar.right + 0.5) {
        issues.push(`clip:${item.label}:${item.r.left.toFixed(1)}..${item.r.right.toFixed(1)} vs ${bar.left.toFixed(1)}..${bar.right.toFixed(1)}`);
      }
    }
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], b = items[j];
        const separated = a.r.right <= b.r.left + 0.5 || b.r.right <= a.r.left + 0.5 || a.r.bottom <= b.r.top + 0.5 || b.r.bottom <= a.r.top + 0.5;
        if (!separated) issues.push(`overlap:${a.label}[${a.r.left.toFixed(1)},${a.r.right.toFixed(1)}]x${b.label}[${b.r.left.toFixed(1)},${b.r.right.toFixed(1)}]`);
      }
    }
    return issues;
  });
  assert.deepEqual(overlaps, [], `${state}: horizon controls must not clip or physically overlap`);
  await assertNoOverflow(page, state);
}

async function toggleManage(page, touch, state) {
  const trigger = page.locator(".hz-manage");
  if (touch) await trigger.tap(); else await trigger.click();
  const isOpen = await page.locator(".hz-popover.manage-pop").count();
  if (isOpen) await page.locator(".hz-popover.manage-pop").waitFor({ state: "visible" });
  else {
    assert.match(state, /close/i, `${state}: Manage should open when expected`);
  }
}

async function closeManage(page, touch, state) {
  const popover = page.locator(".hz-popover.manage-pop");
  if (!(await popover.count())) return;
  await page.keyboard.press("Escape");
  try {
    await popover.waitFor({ state: "detached", timeout: 1500 });
    return;
  } catch {
    // Some browsers keep Escape inside a focused native select; fall back to the trigger.
  }
  const trigger = page.locator(".hz-manage");
  if (touch) await trigger.tap(); else await trigger.click();
  await popover.waitFor({ state: "detached" });
  assert.ok(state, "Manage popover closed");
}

async function chooseLanguage(page, lang, touch) {
  await toggleManage(page, touch, "language open");
  const popover = page.locator(".hz-popover.manage-pop");
  await popover.getByLabel(language).selectOption(lang);
  await closeManage(page, touch, "language close");
}

async function assertUtilitiesReachable(page, touch, state) {
  await toggleManage(page, touch, `${state} open`);
  const popover = page.locator(".hz-popover.manage-pop");
  await popover.waitFor({ state: "visible" });
  const controls = popover.locator(utilityControls);
  await controls.first().waitFor({ state: "visible" });
  const hits = await hitTargets(page, `.hz-popover.manage-pop ${utilityControls}`, state);
  assert.equal(hits.length, 4, `${state}: expected 4 reachable utility controls`);
  assert.deepEqual(hits.filter(({ reachable }) => !reachable), [], `${state}: utilities must stay tappable`);
  if (touch) {
    for (const hit of hits) assert.ok(hit.width >= 44 && hit.height >= 44, `${state}: ${hit.control} target ${hit.width}×${hit.height} must be at least 44px`);
  }
  const shortcuts = await page.locator(".hz-popover.manage-pop .shortcuts-trigger").count();
  assert.equal(shortcuts, 1, `${state}: Manage keeps one shortcuts trigger`);
  assert.equal(await popover.locator(".appearance-trigger, .theme-toggle").count(), 0, `${state}: appearance is not duplicated in Manage`);
  await closeManage(page, touch, `${state} close`);
}

async function assertSearchModal(page, state, expected) {
  const modal = page.locator(".cmd-modal");
  await modal.waitFor({ state: "visible" });
  assert.equal(await modal.getAttribute("role"), "dialog", `${state}: command modal is a dialog`);
  const input = modal.locator("input.search");
  assert.equal(await input.evaluate((node) => node === node.ownerDocument.activeElement), true, `${state}: search input receives focus`);
  const modalHits = await hitTargets(page, ".cmd-modal .cmd-close, .cmd-modal input.search", state);
  assert.deepEqual(modalHits.filter(({ reachable }) => !reachable), [], `${state}: modal controls stay reachable`);
  await assertNoOverflow(page, state);
  await input.fill(expected);
}

for (const [engine, browserType] of Object.entries({ chromium, webkit })) {
  await test(`${engine}: horizon command search and Manage controls stay actionable`, async (t) => {
    const browser = await browserType.launch();
    try {
      for (const [width, height] of [[1920, 1080], [1280, 800], [768, 844], [390, 844], [375, 844]]) {
        for (const lang of ["en", "zh-CN"]) {
          for (const mode of ["light", "dark"]) {
            await t.test(`${width}×${height} ${lang} ${mode}`, async () => {
              const touch = width <= 960;
              const context = await browser.newContext({ viewport: { width, height }, locale: lang, colorScheme: mode, hasTouch: touch });
              try {
                const external = [];
                await context.route((target) => target.origin !== base.origin, async (route) => {
                  const request = route.request();
                  external.push([request.url(), request.resourceType(), request.headers().referer]);
                  if (request.url() === repo && request.isNavigationRequest()) {
                    await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Navigation probe</title>" });
                  } else {
                    await route.abort();
                  }
                });
                const page = await context.newPage();
                page.setDefaultTimeout(5000);
                await page.goto(base.href);
                await page.getByLabel(/^(Local passphrase|本机口令)$/).fill(passphrase);
                assert.equal(await page.locator(`a[href="${repo}"]`).count(), 0, "GitHub link stays out of the horizon");
                await page.getByRole("button", { name: /^(Enter Folio|进入 Folio)$/ }).click();
                await chooseLanguage(page, lang, touch);
                assert.equal(await page.locator("html").getAttribute("data-theme"), mode);
                await assertHorizon(page, touch, "horizon");
                await assertUtilitiesReachable(page, touch, "management controls");

                // Open the command modal from the horizon search control.
                if (touch) await page.locator(".hz-search").tap(); else await page.locator(".hz-search").click();
                await assertSearchModal(page, "no results", "Folio missing search fixture 019ed23");
                await page.locator(".cmd-modal .search-status").getByText(noMatch[lang], { exact: true }).waitFor();
                await assertNoOverflow(page, "no results");

                const query = "核对空状态是否";
                await page.locator(".cmd-modal input.search").fill(query);
                await page.locator(".cmd-modal [role='listbox']").getByRole("option", { name: new RegExp(taskTitle) }).waitFor();
                assert.equal(await page.locator(".cmd-modal [role='listbox']").getByText(noMatch[lang], { exact: true }).count(), 0);
                assert.deepEqual(external, [], "no background external request");
                if (screenshots && (width === 1920 || width === 375)) {
                  await page.screenshot({ path: path.join(screenshots, `${engine}-${width}-${lang}-${mode}.png`) });
                }
                const closeSearch = page.locator(".cmd-modal .cmd-close");
                if (touch) await closeSearch.tap(); else await closeSearch.click();
                await page.locator(".cmd-modal").waitFor({ state: "detached" });

                // Reopen the modal; the shared query is preserved and GitHub opens from Manage without leaving the page.
                const overview = page.url();
                await toggleManage(page, touch, "github open");
                const gitHub = page.locator(`.hz-popover.manage-pop .manage-utilities a[href="${repo}"]`);
                const [popup] = await Promise.all([page.waitForEvent("popup"), touch ? gitHub.tap() : gitHub.click()]);
                await popup.waitForURL(repo);
                assert.equal(await popup.evaluate(() => globalThis.opener), null);
                assert.deepEqual(external, [[repo, "document", undefined]]);
                assert.equal(page.url(), overview);
                await popup.close();
                await closeManage(page, touch, "github close");

                if (touch) await page.locator(".hz-search").tap(); else await page.locator(".hz-search").click();
                const searchInput = page.locator(".cmd-modal input.search");
                await searchInput.waitFor({ state: "visible" });
                assert.equal(await searchInput.inputValue(), query);
                const results = page.locator(".cmd-modal [role='listbox']");
                const result = results.getByRole("option", { name: new RegExp(taskTitle) });
                await result.waitFor();
                if (touch) await result.tap(); else await result.click();
                await page.getByRole("heading", { name: taskTitle, exact: true }).waitFor();
                assert.notEqual(page.url(), overview);
              } finally {
                await context.close();
              }
            });
          }
        }
      }
    } finally {
      await browser.close();
    }
  });
}