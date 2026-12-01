import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run against a loopback production preview initialized by seed-board-preview.ts.
const [url, passphraseFile, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && passphraseFile && playwrightModule,
  "Usage: node scripts/check-board-layout.mjs <loopback URL> <passphrase file> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
// Reviewers supply their own Playwright install; it is not a Folio dependency.
const playwright = await import(path.resolve(playwrightModule, "index.mjs"));
const passphrase = (await readFile(passphraseFile, "utf8")).trim();
const sizes = [[1920, 1080], [2200, 1080], [1440, 900], [1280, 800], [1024, 800], [961, 800], [960, 800], [768, 844], [390, 844], [375, 844]];
const tolerance = 0.6; // Subpixel DOMRects versus integer CSSOM scroll dimensions.

for (const engine of ["chromium", "webkit"]) {
  await test(`${engine}: long task cards stay inside the board lanes`, async (t) => {
    const browser = await playwright[engine].launch();
    try {
      for (const [width, height] of sizes) {
        await t.test(`${width}×${height}`, async () => {
          const page = await browser.newPage({ viewport: { width, height }, locale: "zh-CN" });
          try {
            page.setDefaultTimeout(5000);
            await page.goto(new URL("/tasks", base).href);
            await page.getByLabel(/^(Language|界面语言)$/).selectOption("zh-CN");
            await page.getByLabel("本机口令").fill(passphrase);
            await page.getByRole("button", { name: "进入 Folio" }).click();
            const board = page.locator(".board");
            const last = board.locator('[data-task-id="tsk_board_last"]');
            await last.waitFor();

            const stacked = width <= 960;
            const geometry = await board.evaluate((element, { stacked, tolerance }) => {
              const doc = element.ownerDocument;
              const style = (node) => doc.defaultView.getComputedStyle(node);
              const box = (node) => node.getBoundingClientRect();
              const content = element.closest(".content");
              const wrap = element.closest(".page-wrap");
              const main = content.closest(".main");
              const columns = [...element.querySelectorAll(".column")];
              const done = element.querySelector('.column[data-status="done"]');
              const finalCard = done.querySelector(".task-card:last-child");
              const cards = [...element.querySelectorAll(".task-card")];
              const contentOverflow = content.scrollWidth - content.clientWidth;
              const bottom = content.scrollHeight - content.clientHeight;
              const lastInitiallyBelow = box(finalCard).top >= box(content).bottom;
              const targetScroll = Math.min(bottom, content.scrollTop + box(finalCard).bottom - box(content).bottom + 4);
              content.scrollTop = targetScroll;
              if (!stacked) element.scrollLeft = element.scrollWidth;

              const horizontalEscapes = [];
              for (const card of cards) {
                const lane = card.closest(".column");
                const laneStyle = style(lane);
                const { left, right } = box(card);
                if (left < box(lane).left + parseFloat(laneStyle.paddingLeft) - tolerance ||
                    right > box(lane).right - parseFloat(laneStyle.paddingRight) + tolerance ||
                    card.scrollWidth > card.clientWidth) {
                  horizontalEscapes.push(card.dataset.taskId);
                  continue;
                }
                for (const text of card.querySelectorAll("h3, .task-next, .chip")) {
                  const range = doc.createRange();
                  range.selectNodeContents(text);
                  const textStyle = style(text);
                  const textBox = box(text);
                  const innerLeft = textBox.left + parseFloat(textStyle.paddingLeft) + parseFloat(textStyle.borderLeftWidth);
                  const innerRight = textBox.right - parseFloat(textStyle.paddingRight) - parseFloat(textStyle.borderRightWidth);
                  if ([...range.getClientRects()].some((rect) => rect.left < innerLeft - tolerance || rect.right > innerRight + tolerance)) {
                    horizontalEscapes.push(`${card.dataset.taskId} ${text.className || text.tagName}`);
                  }
                }
              }

              const next = element.querySelector('[data-task-id="tsk_board_next"] .task-next');
              const nextStyle = style(next);
              const bottomCards = [...done.querySelectorAll(".task-card")].slice(-4);
              const visibleAtBottom = bottomCards.filter((card) => {
                const rect = box(card);
                return rect.left >= box(element).left - tolerance &&
                  rect.right <= box(element).left + element.clientWidth + tolerance &&
                  rect.top >= box(content).top - tolerance && rect.bottom <= box(content).bottom + tolerance;
              }).map((card) => card.dataset.taskId);
              return {
                labels: columns.map((col) => col.getAttribute("aria-label")),
                counts: columns.map((col) => col.querySelectorAll(".task-card").length),
                columnWidths: columns.map((col) => box(col).width),
                columnTops: columns.map((col) => box(col).top),
                columnOverflow: columns.map((col) => col.scrollWidth - col.clientWidth),
                client: element.clientWidth, extent: element.scrollWidth, scrollLeft: element.scrollLeft,
                tailGap: box(element).left + element.clientWidth - box(columns.at(-1)).right,
                wrapWidth: box(wrap).width,
                marginDelta: (box(wrap).left - box(main).left) - (box(main).right - box(wrap).right),
                contentOverflow, bottom, targetScroll, scrollTop: content.scrollTop, lastInitiallyBelow,
                visibleAtBottom,
                horizontalEscapes,
                nextHeight: box(next).height, nextLineHeight: parseFloat(nextStyle.lineHeight),
                nextClippedVertically: next.scrollHeight > next.clientHeight,
                metaSingleLine: [...element.querySelectorAll(".task-card-top .tiny")].every((span) =>
                  Math.abs(box(span).height - parseFloat(style(span).lineHeight)) <= tolerance),
              };
            }, { stacked, tolerance });

            const g = geometry;
            t.diagnostic(`board=${g.client}/${g.extent} x=${g.scrollLeft}; lanes=${g.columnWidths.join(",")} overflow=${g.columnOverflow.join(",")}; contentOverflow=${g.contentOverflow}; bottomCards=${g.visibleAtBottom.length}`);
            assert.deepEqual(g.labels, ["待办", "可开始", "进行中", "受阻", "待验收", "已完成", "已关闭"]);
            assert.deepEqual(g.counts, [1, 0, 1, 0, 0, 25, 0]);
            const gridMin = 7 * 200 + 6 * 8;
            assert.equal(g.extent, stacked ? g.client : Math.max(gridMin, g.client), "board width must come from lanes, not card text");
            assert.ok(g.columnOverflow.every((value) => value <= 0), "no lane scrolls horizontally");
            assert.ok(g.contentOverflow <= 0, "main content does not scroll horizontally");
            assert.deepEqual(g.horizontalEscapes, [], "cards and text stay inside their horizontal padding");
            assert.ok(Math.abs(g.tailGap) <= tolerance, "no extra space past the last lane");
            assert.equal(g.scrollLeft, stacked ? 0 : g.extent - g.client);
            assert.ok(g.lastInitiallyBelow && g.bottom > 0 && Math.abs(g.scrollTop - g.targetScroll) <= 1,
              "the last Done card requires scrolling below the initial viewport");
            assert.deepEqual(g.visibleAtBottom, ["tsk_board_title", "tsk_board_next", "tsk_board_chip", "tsk_board_last"],
              "the long-text cards and the ordinary last card are fully visible together");
            if (stacked) {
              assert.ok(g.columnWidths.every((value) => Math.abs(value - g.client) <= tolerance));
              assert.ok(g.columnTops.every((top, index, tops) => index === 0 || top > tops[index - 1]));
            } else {
              assert.ok(g.columnWidths.every((value) => Math.abs(value - Math.max(200, (g.client - 48) / 7)) <= tolerance));
              assert.ok(g.columnTops.every((top) => top === g.columnTops[0]));
              if (width >= 1920) {
                assert.equal(g.wrapWidth, 1600);
                assert.ok(Math.abs(g.marginDelta) <= tolerance, "wide page margins stay centered");
              }
            }
            assert.ok(Math.abs(g.nextHeight - g.nextLineHeight * 2) <= tolerance && g.nextClippedVertically,
              "long next step is still clamped to two lines");
            assert.ok(g.metaSingleLine, "project and owner metadata stay on one line");

            if (screenshots) await page.screenshot({ path: path.join(screenshots, `board-${engine}-${width}.png`) });
            if (width === 1920) {
              await last.click();
              await page.locator(".detail").getByRole("heading", { name: "末张普通卡 · Board preview end" }).waitFor();
              assert.equal(new URL(page.url()).pathname, "/tasks/tsk_board_last");
              // Detail replaces the board; returning restores focus to the card.
              await page.getByRole("button", { name: "返回任务" }).click();
              await last.and(page.locator(":focus")).waitFor();
              await page.getByRole("combobox", { name: "状态", exact: true }).selectOption("in_progress");
              const status = page.locator('.filter-bar [role="status"]');
              await page.locator('.board [data-task-id="tsk_board_middle"]').waitFor();
              assert.match(await status.textContent(), /1/);
              await page.getByRole("button", { name: "列表", exact: true }).click();
              await page.locator('.list [data-task-id="tsk_board_middle"]').waitFor();
              assert.equal(await page.locator(".list tbody tr").count(), 1);
            }
          } finally {
            await page.close();
          }
        });
      }
    } finally {
      await browser.close();
    }
  });
}
