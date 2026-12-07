import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against a loopback production preview initialized by seed-task-list-preview.ts.
const [url, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && playwrightModule,
  "Usage: node scripts/check-task-list-layout.mjs <loopback URL> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
// Reviewers supply their own Playwright install; it is not a Folio dependency.
const playwright = await import(path.resolve(playwrightModule, "index.mjs"));
const sizes = [[1920, 1080], [1280, 800], [1024, 768], [961, 800], [960, 800], [768, 1024], [390, 844], [375, 812]];
const labels = {
  "zh-CN": ["待办", "进行中", "受阻", "待验收", "已完成", "已关闭"],
  en: ["Backlog", "In progress", "Blocked", "Awaiting acceptance", "Done", "Closed"],
};

for (const engine of ["chromium", "webkit"]) {
  await test(`${engine}: task list status and row navigation`, async (t) => {
    const browser = await playwright[engine].launch();
    try {
      for (const [lang, statuses] of Object.entries(labels)) {
        const english = lang === "en";
        const page = await browser.newPage({ locale: "zh-CN" });
        try {
          page.setDefaultTimeout(5000);
          await page.goto(new URL("/tasks", base).href);
          await page.getByLabel("本机口令").fill("demo-owner");
          await page.getByRole("button", { name: "进入 Folio" }).click();
          await page.getByLabel("界面语言").selectOption(lang);
          await page.getByRole("button", { name: english ? "List" : "列表", exact: true }).click();
          const table = page.locator("table.task-list");
          const row = table.getByRole("row").filter({ hasText: "github:github:example/folio#128-preview-0001" });
          await row.waitFor();
          const status = row.locator("td:first-child .chip");
          const title = row.locator(".row-title");
          const taskTitle = await title.textContent();
          const taskId = await row.getAttribute("data-task-id");
          const detail = page.locator(".detail").getByRole("heading", { name: taskTitle, exact: true });

          for (const [width, height] of sizes) await t.test(`${lang} ${width}×${height}`, async (subtest) => {
            await page.setViewportSize({ width, height });
            await page.evaluate(() => globalThis.document.fonts.ready.then(() => undefined));
            const layout = await row.evaluate((fixture) => {
              const doc = fixture.ownerDocument;
              const table = fixture.closest("table");
              const wrap = table.closest(".table-wrap");
              const root = doc.documentElement;
              const box = (el) => el.getBoundingClientRect();
              const rects = (el) => {
                const range = doc.createRange();
                range.selectNodeContents(el);
                return [...range.getClientRects()];
              };
              const lines = (el) => new Set(rects(el).map((rect) => rect.top)).size;
              const includes = (outer, inner) => inner.left >= outer.left - 0.6 && inner.right <= outer.right + 0.6 &&
                inner.top >= outer.top - 0.6 && inner.bottom <= outer.bottom + 0.6;
              const horizontal = (el) => [el.scrollWidth, el.clientWidth];
              const columns = (row) => [...row.cells].map((cell) => doc.defaultView.getComputedStyle(cell).display);
              const header = table.tHead.rows[0].cells[0];
              const marks = [...fixture.querySelectorAll(".chips > span")];
              return {
                viewport: horizontal(root), wrapper: horizontal(wrap),
                status: [...table.querySelectorAll("tbody td:first-child .chip")].map((chip) => {
                  const cell = chip.closest("td");
                  return { text: chip.textContent, lines: lines(chip), fragments: chip.getClientRects().length,
                    fits: includes(box(cell), box(chip)) && rects(chip).every((rect) => includes(box(chip), rect)) &&
                      box(chip).right <= box(cell.nextElementSibling).left + 0.6,
                    aligned: Math.abs(box(chip).left - rects(header)[0].left) <= 0.6 };
                }),
                title: lines(fixture.querySelector(".row-title")),
                marks: marks.map((mark) => ({ lines: lines(mark), top: box(mark).top, fits: includes(box(fixture.cells[1]), box(mark)) })),
                columns: columns(table.tHead.rows[0]),
                rowColumns: columns(fixture),
                next: lines(fixture.cells[2]),
              };
            });
            const seen = new Set(layout.status.map(({ text }) => text));
            assert.deepEqual(seen, new Set(statuses), "fixture covers all six localized statuses");
            subtest.diagnostic(`status=${layout.status.map(({ text, lines }) => `${text}:${lines}`).join(", ")}; ` +
              `scroll/client root=${layout.viewport.join("/")} wrap=${layout.wrapper.join("/")}; ` +
              `text lines title=${layout.title} marks=${layout.marks.map(({ lines }) => lines).join("/")} next=${layout.next}`);
            assert.deepEqual(layout.status.filter(({ lines, fragments, fits, aligned }) => lines !== 1 || fragments !== 1 || !fits || !aligned), [],
              "each status stays on one line in a single capsule inside the first column and aligned with its header");
            assert.ok(layout.viewport[0] <= layout.viewport[1], "document does not scroll horizontally");
            assert.ok(layout.wrapper[0] <= layout.wrapper[1], "list wrapper does not scroll horizontally");
            assert.deepEqual(layout.columns, width <= 960 ? ["table-cell", "table-cell", "none", "none"] : Array(4).fill("table-cell"));
            assert.deepEqual(layout.rowColumns, layout.columns, "row cells and headers use the same responsive column layout");
            assert.equal(layout.marks.length, 4, "fixture includes project, workflow, external reference and relation count");
            assert.ok(layout.marks.every(({ fits }) => fits), "marks stay inside the title cell");
            if (width === 375) {
              assert.ok(layout.title > 1 && layout.marks[0].lines > 1 && layout.marks[2].lines > 1,
                "the title, long project name and external reference can still wrap");
              assert.ok(layout.marks[2].top > layout.marks[0].top, "marks can move onto a later line");
            }
            if (width === 1280) assert.ok(layout.title > 1 && layout.next > 1, "long title and next step still wrap on desktop");
            if (screenshots && [1920, 1280, 960, 390, 375].includes(width)) {
              await table.locator("thead").scrollIntoViewIfNeeded();
              await page.screenshot({ path: path.join(screenshots, `task-list-${engine}-${lang}-${width}.png`) });
            }

            if ([1280, 375].includes(width)) {
              for (const activate of [() => status.click(), () => title.click(), () => row.press("Enter"), () => row.press("Space")]) {
                await activate();
                await detail.waitFor();
                assert.equal(new URL(page.url()).pathname, `/tasks/${taskId}`);
                await page.getByRole("button", { name: english ? "Back to tasks" : "返回任务", exact: true }).click();
                await row.waitFor();
              }
              const boardButton = page.getByRole("button", { name: english ? "Board" : "看板", exact: true });
              await boardButton.click();
              const card = page.locator(`.column[data-status="awaiting_review"] .task-card[data-task-id="${taskId}"]`);
              await card.getByRole("heading", { name: taskTitle, exact: true }).waitFor();
              await card.click();
              await detail.waitFor();
              assert.equal(new URL(page.url()).pathname, `/tasks/${taskId}`);
              await page.getByRole("button", { name: english ? "Back to tasks" : "返回任务", exact: true }).click();
              await page.getByRole("button", { name: english ? "List" : "列表", exact: true }).click();
              await row.waitFor();
              subtest.diagnostic("status click, title click, Enter, Space and board card each opened the matching detail route and heading");
            }
          });
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
}
