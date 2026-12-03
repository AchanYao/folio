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
const preview = ["title", "next", "chip", "done_4", "done_5"].map((id) => `tsk_board_${id}`);
const languages = [
  { lang: "zh-CN", labels: ["待办", "进行中", "受阻", "待验收", "已完成", "已关闭"],
    history: "查看全部（还有 39 条）", board: "看板", list: "列表", project: "项目", status: "状态", back: "返回任务", searchResults: "在任务板查看 1 条" },
  { lang: "en", labels: ["Backlog", "In progress", "Blocked", "Awaiting acceptance", "Done", "Closed"],
    history: "View all (39 more)", board: "Board", list: "List", project: "Project", status: "Status", back: "Back to tasks", searchResults: "View on task board (1)" },
];

for (const engine of ["chromium", "webkit"]) {
  await test(`${engine}: Done preview, history and board layout`, async (t) => {
    const browser = await playwright[engine].launch();
    try {
      for (const { lang, labels, history, board: boardLabel, list, project, status, back, searchResults } of languages) {
        for (const [width, height] of sizes) await t.test(`${lang} ${width}×${height}`, async (subtest) => {
          const page = await browser.newPage({ viewport: { width, height }, locale: "zh-CN", colorScheme: "light" });
          try {
            page.setDefaultTimeout(5000);
            await page.goto(new URL("/tasks", base).href);
            await page.getByLabel("本机口令").fill(passphrase);
            await page.getByRole("button", { name: "进入 Folio" }).click();
            await page.getByLabel("界面语言").selectOption(lang);
            const board = page.locator(".board");
            const done = board.locator('.column[data-status="done"]');
            const entry = done.getByRole("button", { name: history, exact: true });
            await entry.waitFor();
            assert.equal(await done.locator("header span").textContent(), "44");
            assert.equal(await done.locator("button:not(.task-card)").count(), 1);
            assert.deepEqual(await done.locator(".task-card").evaluateAll((cards) => cards.map((card) => card.dataset.taskId)), preview);
            assert.equal(await done.locator(".cards > :last-child").textContent(), history);

            const stacked = width <= 960;
            const geometry = await board.evaluate((element, { stacked, tolerance }) => {
              const doc = element.ownerDocument;
              const style = (node) => doc.defaultView.getComputedStyle(node);
              const box = (node) => node.getBoundingClientRect();
              const content = element.closest(".content");
              const wrap = element.closest(".page-wrap");
              const main = content.closest(".main");
              const columns = [...element.querySelectorAll(".column")];
              const entry = element.querySelector(".done-history");
              const cards = [...element.querySelectorAll(".task-card"), entry];
              const contentOverflow = content.scrollWidth - content.clientWidth;
              const bottom = content.scrollHeight - content.clientHeight;
              if (!stacked) element.scrollLeft = element.scrollWidth;

              const horizontalEscapes = [];
              for (const card of cards) {
                const lane = card.closest(".column");
                const laneStyle = style(lane);
                const { left, right } = box(card);
                if (left < box(lane).left + parseFloat(laneStyle.paddingLeft) - tolerance ||
                    right > box(lane).right - parseFloat(laneStyle.paddingRight) + tolerance ||
                    card.scrollWidth > card.clientWidth) {
                  horizontalEscapes.push(card.dataset.taskId ?? "Done history button");
                  continue;
                }
                for (const text of card === entry ? [entry] : card.querySelectorAll("h3, .task-next, .chip")) {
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

              const next = element.querySelector('[data-task-id="tsk_board_middle"] .task-next');
              const nextStyle = style(next);
              const previewSha = element.querySelector('[data-task-id="tsk_board_next"] .task-next');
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
                contentOverflow, bottom, pageHeight: content.scrollHeight,
                entryHeight: box(entry).height,
                entryClipped: entry.scrollHeight > entry.clientHeight,
                previewShaClipped: previewSha.scrollHeight > previewSha.clientHeight,
                horizontalEscapes,
                nextHeight: box(next).height, nextLineHeight: parseFloat(nextStyle.lineHeight),
                nextClippedVertically: next.scrollHeight > next.clientHeight,
                metaSingleLine: [...element.querySelectorAll(".task-card-top .tiny")].every((span) =>
                  Math.abs(box(span).height - parseFloat(style(span).lineHeight)) <= tolerance),
              };
            }, { stacked, tolerance });

            const g = geometry;
            subtest.diagnostic(`Done=44/5/39; board=${g.client}/${g.extent} x=${g.scrollLeft}; lanes=${g.columnWidths.join(",")} overflow=${g.columnOverflow.join(",")}; contentOverflow=${g.contentOverflow}; pageHeight=${g.pageHeight}; verticalScroll=${g.bottom}; historyTarget=${g.entryHeight}px`);
            assert.deepEqual(g.labels, labels);
            assert.deepEqual(g.counts, [1, 1, 0, 0, 5, 1]);
            const gaps = (labels.length - 1) * 8;
            const gridMin = labels.length * 200 + gaps;
            assert.equal(g.extent, stacked ? g.client : Math.max(gridMin, g.client), "board width must come from lanes, not card text");
            assert.ok(g.columnOverflow.every((value) => value <= 0), "no lane scrolls horizontally");
            assert.ok(g.contentOverflow <= 0, "main content does not scroll horizontally");
            assert.deepEqual(g.horizontalEscapes, [], "cards and text stay inside their horizontal padding");
            assert.ok(Math.abs(g.tailGap) <= tolerance, "no extra space past the last lane");
            assert.equal(g.scrollLeft, stacked ? 0 : g.extent - g.client);
            assert.ok(!g.entryClipped && !g.previewShaClipped, "history label and preview SHA fit without clipping");
            if (width === 1920) assert.equal(g.bottom, 0, "the wide desktop board fits on one screen");
            if (width === 1280) assert.ok(g.bottom <= height / 5, "long-text previews do not turn the desktop board into a long page");
            if (stacked) {
              assert.ok(g.entryHeight >= 44, "history button meets the touch target");
              assert.ok(g.columnWidths.every((value) => Math.abs(value - g.client) <= tolerance));
              assert.ok(g.columnTops.every((top, index, tops) => index === 0 || top > tops[index - 1]));
            } else {
              assert.ok(g.columnWidths.every((value) => Math.abs(value - Math.max(200, (g.client - gaps) / labels.length)) <= tolerance));
              assert.ok(g.columnTops.every((top) => top === g.columnTops[0]));
              if (width >= 1920) {
                assert.equal(g.wrapWidth, 1600);
                assert.ok(Math.abs(g.marginDelta) <= tolerance, "wide page margins stay centered");
              }
            }
            assert.ok(Math.abs(g.nextHeight - g.nextLineHeight * 2) <= tolerance && g.nextClippedVertically,
              "long next step is still clamped to two lines");
            assert.ok(g.metaSingleLine, "project and owner metadata stay on one line");

            if (width <= 960) await entry.scrollIntoViewIfNeeded();
            if (screenshots) await page.screenshot({ path: path.join(screenshots, `board-${engine}-${lang}-${width}.png`) });
            if ([1920, 1280, 768, 390, 375].includes(width)) {
              const english = lang === "en";
              const projectFilter = page.getByRole("combobox", { name: project, exact: true });
              const statusFilter = page.getByRole("combobox", { name: status, exact: true });
              const search = page.locator("input.search");
              const listMode = page.getByRole("button", { name: list, exact: true });
              const boardMode = page.getByRole("button", { name: boardLabel, exact: true });
              const backlog = page.locator('[data-task-id="tsk_board_backlog"]');
              const root = page.locator("html");
              for (const theme of ["light", "dark"]) {
                if (theme === "dark") await page.getByRole("button", { name: english ? "Switch to dark mode" : "切换到深色模式", exact: true }).click();
                assert.equal(await root.getAttribute("data-theme"), theme);
                assert.deepEqual(await board.locator(".column").evaluateAll((lanes) => lanes.map((lane) => lane.getAttribute("aria-label"))), labels);
                assert.deepEqual((await statusFilter.locator("option").allTextContents()).slice(1), labels);
                if (theme === "dark" && screenshots) {
                  await board.scrollIntoViewIfNeeded();
                  await page.screenshot({ path: path.join(screenshots, `board-${engine}-${lang}-${width}-dark.png`) });
                }
                await listMode.click();
                await backlog.waitFor();
                assert.equal(await backlog.locator(".chip").first().textContent(), labels[0]);
                await backlog.click();
                await page.getByRole("tab", { name: english ? "Properties" : "属性", exact: true }).click();
                await page.getByRole("button", { name: english ? "Edit properties" : "编辑属性", exact: true }).click();
                const edit = page.locator('select[name="status"]');
                await edit.waitFor();
                assert.equal(await edit.inputValue(), "backlog");
                assert.deepEqual(await edit.locator("option").allTextContents(), labels.slice(0, 4));
                await page.getByRole("button", { name: english ? "Cancel" : "取消", exact: true }).click();
                await page.getByRole("button", { name: back, exact: true }).click();
                await boardMode.click();
                await entry.waitFor();
              }
              await page.getByRole("button", { name: english ? "Switch to light mode" : "切换到明亮模式", exact: true }).click();
              const oldTitle = "旧任务 · HistoryNeedle";
              const oldRow = page.locator('.list tr[data-task-id="tsk_board_last"]');
              const oldCard = board.locator('[data-task-id="tsk_board_last"]');
              const oldDetail = page.locator(".detail").getByRole("heading", { name: oldTitle });
              await projectFilter.selectOption("prj_board_preview");
              if (width === 1280) await statusFilter.selectOption("done");
              await search.fill("Board history");
              await page.locator(".chip-remove").filter({ hasText: "Board history" }).waitFor();
              await entry.waitFor();
              if (stacked) {
                assert.equal(await board.locator('.column[data-status="backlog"]').isVisible(), false, "filtered empty lanes stay hidden on narrow screens");
              }
              const initialHistoryLength = await page.evaluate(() => globalThis.history.length);
              if (width === 1280 || width === 768) {
                await done.locator(".task-card").last().focus();
                // macOS WebKit's default Tab policy skips buttons; Option+Tab includes them.
                await page.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
                await entry.and(page.locator(":focus")).waitFor();
                await page.keyboard.press(width === 1280 ? "Enter" : "Space");
              } else {
                await entry.click();
              }
              await oldRow.waitFor();
              assert.equal(await page.evaluate(() => globalThis.history.length), initialHistoryLength);
              assert.equal(await page.locator(".content").evaluate((node) => node.scrollTop), 0);
              await listMode.and(page.locator(":focus")).waitFor();
              for (const browserBack of [false, true]) {
                await oldRow.click();
                await oldDetail.waitFor();
                assert.equal(new URL(page.url()).pathname, "/tasks/tsk_board_last");
                if (browserBack) await page.goBack();
                else await page.getByRole("button", { name: back, exact: true }).click();
                await oldRow.and(page.locator(":focus")).waitFor();
                assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, "/tasks");
                assert.equal(await statusFilter.inputValue(), "done");
                assert.equal(await projectFilter.inputValue(), "prj_board_preview");
                assert.equal(await search.inputValue(), "Board history");
                assert.equal(await page.locator(".list tbody tr").count(), 44);
              }
              if (width === 1920 || width === 390) {
                await page.getByRole("button", { name: boardLabel, exact: true }).click();
                await entry.waitFor();
                assert.equal(await oldCard.count(), 0);
                await page.getByRole("button", { name: english ? "Overview" : "总览", exact: true }).click();
                const row = page.locator(".project-table tbody tr").filter({ hasText: "Board Layout Preview" });
                await row.waitFor();
                assert.deepEqual((await row.locator("td").allTextContents()).slice(3, 5), [`${labels[1]} 1`, `${labels[3]} 0`]);
                await search.fill("HistoryNeedle");
                const hit = page.getByRole("option", { name: new RegExp(oldTitle) });
                await hit.click();
                await oldDetail.waitFor();
                await oldDetail.click();
                await search.click();
                await page.getByRole("button", { name: searchResults, exact: true }).click();
                await oldCard.click();
                await oldDetail.waitFor();
                await page.getByRole("button", { name: back, exact: true }).click();
                await oldCard.and(page.locator(":focus")).waitFor();
              }
              subtest.diagnostic("History preserved project/search/status and restored row focus on Back to tasks and browser Back");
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
