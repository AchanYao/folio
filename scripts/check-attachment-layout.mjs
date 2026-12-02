import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against a loopback production preview initialized by seed-language-preview.ts.
const [url, passphraseFile, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && passphraseFile && playwrightModule,
  "Usage: node scripts/check-attachment-layout.mjs <loopback URL> <passphrase file> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
const { chromium } = await import(path.resolve(playwrightModule, "index.mjs"));
const passphrase = (await readFile(passphraseFile, "utf8")).trim();
const original = "原文 Preview ファイル.txt";
const taskTitle = "混合语言 Mixed-language タイトル";
const copy = {
  en: { tasks: "Tasks", tab: "Attachments & artifacts", heading: "File attachments", picker: "Choose attachments", drop: "Drop files here or choose files", download: "Download" },
  "zh-CN": { tasks: "任务", tab: "附件与产物", heading: "文件附件", picker: "选择附件", drop: "把文件拖到这里，或选择文件", download: "下载" },
};
const language = /^(Language|界面语言)$/;

await test("the attachments tab fits both languages and keeps the native chooser reachable", async (t) => {
  const browser = await chromium.launch();
  try {
    for (const [width, height] of [[1920, 1080], [1280, 800], [768, 844], [390, 844], [375, 844]]) {
      await t.test(`${width}×${height}`, async () => {
        const start = width === 1280 ? "zh-CN" : "en";
        const other = start === "en" ? "zh-CN" : "en";
        const context = await browser.newContext({ viewport: { width, height }, locale: other });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(5000);
          await page.goto(url);
          await page.getByLabel(/^(Local passphrase|本机口令)$/).fill(passphrase);
          await page.getByRole("button", { name: /^(Enter Folio|进入 Folio)$/ }).click();
          await page.getByLabel(language).selectOption(start);
          await page.getByRole("button", { name: copy[start].tasks, exact: true }).click();
          await page.getByText(taskTitle, { exact: true }).click();
          await page.getByRole("tab", { name: copy[start].tab }).click();
          const writes = [];
          page.on("request", (request) => {
            if (!/^(GET|HEAD)$/.test(request.method())) writes.push(request.method());
          });
          const widths = [];
          for (const [step, lang] of [start, other, start].entries()) {
            const text = copy[lang];
            if (step > 0) await page.getByLabel(language).selectOption(lang);
            await page.getByRole("tab", { name: text.tab, selected: true }).waitFor();
            const heading = page.getByRole("heading", { name: text.heading });
            await heading.waitFor();
            await page.getByText(original, { exact: true }).waitFor();
            assert.equal(await page.locator("html").getAttribute("lang"), lang);
            const geometry = await heading.evaluate((element) => {
              const root = element.ownerDocument.scrollingElement;
              const box = element.getBoundingClientRect();
              return { viewport: root.clientWidth, pageWidth: root.scrollWidth, left: box.left, right: box.right };
            });
            widths.push({ lang, ...geometry });

            const picker = page.getByLabel(text.picker, { exact: true });
            assert.equal(await picker.getAttribute("type"), "file");
            const chooser = page.waitForEvent("filechooser");
            await page.getByText(text.drop, { exact: true }).click();
            assert.equal((await chooser).isMultiple(), true);
            await page.getByRole("button", { name: text.download, exact: true }).waitFor();
            if (screenshots && step < 2) {
              await page.screenshot({ path: path.join(screenshots, `attachments-${width}-${lang}.png`) });
            }
          }
          assert.deepEqual(writes, [], "language changes and opening the file chooser must not write to the server");
          assert.ok(widths.every(({ viewport, pageWidth, left, right }) =>
            viewport === width && pageWidth === viewport && left >= 0 && right <= viewport),
          `attachment panel exceeds the viewport: ${JSON.stringify(widths)}`);

          const picker = page.getByLabel(copy[start].picker, { exact: true });
          await picker.focus();
          const chooser = page.waitForEvent("filechooser");
          await page.keyboard.press("Enter");
          assert.equal((await chooser).isMultiple(), true);
          assert.deepEqual(writes, []);
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});
