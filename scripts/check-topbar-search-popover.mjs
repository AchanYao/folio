import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against an isolated production preview with DESK_DEMO=1.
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
const topbarControls = ".topbar .search-wrap input.search, .topbar-actions > button";
const collapsedUtilityControls = ".theme-toggle, .shortcuts-trigger, .github-link, .sign-out";

async function assertTopbar(page, state) {
  const hits = await page.locator(topbarControls).evaluateAll((controls) => controls.map((control) => {
    const rect = control.getBoundingClientRect();
    const target = control.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return { control: control.getAttribute("aria-label") || control.textContent.trim(), reachable: control.contains(target), hit: target?.className };
  }));
  assert.equal(hits.length, 2, `${state}: top bar keeps only search and the primary action`);
  assert.deepEqual(hits.filter(({ reachable }) => !reachable), [], `${state}: search must not cover top bar controls`);
  for (const selector of [".language-select", ".theme-toggle", ".github-link", ".sign-out"]) {
    assert.equal(await page.locator(`.topbar ${selector}`).count(), 0, `${state}: ${selector} must stay out of the top bar`);
  }
  assert.equal(await page.locator(".topbar-actions > button").count(), 1, `${state}: only one primary action in the top bar`);
  assert.equal(await page.locator("html").evaluate((root) => root.scrollWidth <= root.ownerDocument.defaultView.innerWidth), true, `${state}: no horizontal overflow`);
}

async function chooseLanguage(page, lang, touch) {
  if (touch) {
    await page.locator(".manage-toggle").tap();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(language).selectOption(lang);
    await dialog.getByRole("button", { name: /^(Cancel|取消)$/ }).tap();
  } else {
    await page.locator(".rail-footer .language-select").selectOption(lang);
  }
}

const utilityControls = ".language-select, .theme-toggle, .github-link, .sign-out";

async function assertUtilitiesReachable(page, touch, state, collapsed = false) {
  if (touch) await page.locator(".manage-toggle").tap();
  const scope = touch ? page.getByRole("dialog") : page.locator(".rail-footer");
  const controls = scope.locator(collapsed ? collapsedUtilityControls : utilityControls);
  await controls.first().waitFor({ state: "visible" });
  const hits = await controls.evaluateAll((nodes) => nodes.map((control) => {
    const rect = control.getBoundingClientRect();
    const target = control.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return {
      label: control.getAttribute("aria-label") || control.textContent.trim(),
      reachable: control.contains(target),
      width: rect.width,
      height: rect.height,
    };
  }));
  assert.equal(hits.length, 4, `${state}: expected 4 reachable utility controls`);
  assert.deepEqual(hits.filter(({ reachable }) => !reachable), [], `${state}: utilities must stay tappable`);
  if (!touch) {
    const shortcuts = await scope.locator(".shortcuts-trigger").evaluateAll((nodes) => nodes.map((control) => {
      const rect = control.getBoundingClientRect();
      const target = control.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { reachable: control.contains(target), width: rect.width, height: rect.height };
    }));
    assert.equal(shortcuts.length, 1, `${state}: desktop rail footer keeps one shortcuts trigger`);
    assert.equal(shortcuts[0].reachable, true, `${state}: shortcuts trigger must stay clickable`);
  }
  if (touch) {
    for (const hit of hits) assert.ok(hit.width >= 44 && hit.height >= 44, `${state}: ${hit.label} target ${hit.width}×${hit.height} must be at least 44px`);
    await page.getByRole("dialog").getByRole("button", { name: /^(Cancel|取消)$/ }).tap();
  }
}

for (const [engine, browserType] of Object.entries({ chromium, webkit })) {
  await test(`${engine}: open search keeps the top bar and management controls actionable`, async (t) => {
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
                const input = page.locator(".topbar input.search");
                const results = page.getByRole("listbox");
                const result = results.getByRole("option", { name: new RegExp(taskTitle) });
                await page.goto(base.href);
                await page.getByLabel(/^(Local passphrase|本机口令)$/).fill(passphrase);
                assert.equal(await page.locator(`a[href="${repo}"]`).count(), 0);
                await page.getByRole("button", { name: /^(Enter Folio|进入 Folio)$/ }).click();
                await chooseLanguage(page, lang, touch);
                assert.equal(await page.locator("html").getAttribute("data-theme"), mode);
                await assertUtilitiesReachable(page, touch, "management controls");
                if (!touch) {
                  await page.locator(".sidebar-toggle").click();
                  assert.equal(await page.locator(".shell").getAttribute("data-sidebar-collapsed"), "true", "collapsed sidebar state");
                  await assertUtilitiesReachable(page, false, "collapsed rail controls", true);
                  await page.locator(".sidebar-toggle").click();
                  assert.equal(await page.locator(".shell").getAttribute("data-sidebar-collapsed"), "false", "expanded sidebar restored");
                }
                await input.fill("Folio missing search fixture 019ed23");
                await results.getByText(noMatch[lang], { exact: true }).waitFor();
                await assertTopbar(page, "no results");

                const query = "核对空状态是否";
                await input.fill(query);
                await result.waitFor();
                await assertTopbar(page, "matching results");
                assert.deepEqual(external, [], "no background external request");
                if (screenshots && (width === 1920 || width === 375)) {
                  await page.screenshot({ path: path.join(screenshots, `${engine}-${width}-${lang}-${mode}.png`) });
                }

                const overview = page.url();
                let gitHub = page.locator(`.rail-footer a[href="${repo}"]`);
                if (touch) {
                  await page.locator(".manage-toggle").tap();
                  gitHub = page.getByRole("dialog").locator(`.manage-utilities a[href="${repo}"]`);
                }
                const [popup] = await Promise.all([page.waitForEvent("popup"), touch ? gitHub.tap() : gitHub.click()]);
                await popup.waitForURL(repo);
                assert.equal(await popup.evaluate(() => globalThis.opener), null);
                assert.deepEqual(external, [[repo, "document", undefined]]);
                assert.equal(page.url(), overview);
                assert.equal(await input.inputValue(), query);
                await popup.close();
                if (touch) {
                  await page.keyboard.press("Escape");
                  await page.getByRole("dialog").waitFor({ state: "detached" });
                }

                await input.blur();
                await input.focus();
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