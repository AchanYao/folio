import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against a loopback production preview initialized by seed-language-preview.ts.
const [url, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && playwrightModule,
  "Usage: node scripts/check-search-layout.mjs <loopback URL> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
const { chromium } = await import(path.resolve(playwrightModule, "index.mjs"));
const copy = {
  en: { label: "Search tasks, IDs, descriptions, or projects", placeholder: "Search tasks, ID, projects", clear: "Clear search", empty: "No matching tasks" },
  "zh-CN": { label: "搜索任务、ID、说明、项目", placeholder: "搜索任务、ID、项目", clear: "清除搜索", empty: "没有匹配的任务" },
};
const language = /^(Language|界面语言)$/;
const query = "混合 Query no-match テスト".repeat(12);

async function measure(input, trailing) {
  return input.evaluate((element, trailingSelector) => {
    const { ownerDocument } = element;
    const view = ownerDocument.defaultView;
    const box = element.getBoundingClientRect();
    const style = view.getComputedStyle(element);
    const textLeft = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const textRight = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    const wrap = element.parentElement;
    const iconRight = wrap.querySelector("svg[aria-hidden]").getBoundingClientRect().right;
    const end = wrap.querySelector(trailingSelector);
    const endLeft = end?.getClientRects().length ? end.getBoundingClientRect().left : null;
    const text = element.value ? style : view.getComputedStyle(element, "::placeholder");
    const canvas = ownerDocument.createElement("canvas").getContext("2d");
    canvas.font = `${text.fontStyle} ${text.fontWeight} ${text.fontSize} ${text.fontFamily}`;
    const placeholderWidth = canvas.measureText(element.placeholder).width;
    const root = ownerDocument.scrollingElement;
    return { textLeft, iconRight, textRight, endLeft, placeholderWidth,
      viewport: root.clientWidth, pageWidth: root.scrollWidth, left: box.left, right: box.right };
  }, trailing);
}

await test("command search reserves space for both languages, the icon and the trailing controls", async (t) => {
  const browser = await chromium.launch();
  try {
    for (const [width, height] of [[1920, 1080], [1280, 800], [768, 844], [390, 844], [375, 844]]) {
      for (const start of ["en", "zh-CN"]) {
        const other = start === "en" ? "zh-CN" : "en";
        await t.test(`${width}×${height} ${start} → ${other} → ${start}`, async () => {
          const context = await browser.newContext({ viewport: { width, height }, locale: other });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(5000);
            await page.goto(url);
            const manage = page.locator(".hz-manage");
            const searchTrigger = page.locator(".hz-search");
            const chooseLanguage = async (lang) => {
              const close = page.locator(".cmd-close");
              if (await close.isVisible()) await close.click();
              await manage.click();
              await page.locator(".manage-pop").getByLabel(language).selectOption(lang);
              await manage.click();
              await searchTrigger.click();
            };
            await chooseLanguage(start);
            const search = (lang) => page.getByRole("combobox", { name: copy[lang].label, exact: true });
            const writes = [];
            await search(start).waitFor();
            page.on("request", (request) => {
              if (!/^(GET|HEAD)$/.test(request.method())) writes.push(request.method());
            });
            const measurements = [];
            for (const state of ["empty", "filled"]) {
              if (state === "filled") await search(start).fill(query);
              for (const [step, lang] of [start, other, start].entries()) {
                if (step > 0) await chooseLanguage(lang);
                const input = search(lang);
                assert.equal(await page.locator("html").getAttribute("lang"), lang);
                assert.equal(await input.getAttribute("placeholder"), copy[lang].placeholder);
                assert.equal(await input.inputValue(), state === "empty" ? "" : query);
                if (state === "filled") {
                  await input.press("End");
                  await page.getByRole("listbox").getByText(copy[lang].empty, { exact: true }).waitFor();
                }
                measurements.push({ lang, state, ...(await measure(input, state === "empty" ? ".search-kbd, .cmd-close" : ".search-clear")) });
                if (screenshots && start === "en" && step < 2) {
                  await page.screenshot({ path: path.join(screenshots, `search-${width}-${lang}-${state}.png`) });
                }
              }
            }
            await page.getByRole("button", { name: copy[start].clear, exact: true })
              .and(page.locator(".search-clear")).click();
            assert.equal(await search(start).inputValue(), "");
            assert.equal(await search(start).evaluate((element) => element.ownerDocument.activeElement === element), true);
            assert.deepEqual(writes, [], "language changes and search must not write to the server");
            const failures = measurements.filter(({ state, textLeft, iconRight, textRight, endLeft, placeholderWidth, viewport, pageWidth, left, right }) =>
              textLeft <= iconRight || textRight <= textLeft ||
              (endLeft !== null && textRight > endLeft) || (state === "filled" && endLeft === null) ||
              (state === "empty" && placeholderWidth > textRight - textLeft) ||
              viewport !== width || pageWidth !== viewport || left < 0 || right > viewport);
            assert.deepEqual(failures, [], "icon or trailing control overlaps search text, text is clipped, or the page overflows");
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
