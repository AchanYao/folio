/* global document, innerHeight, innerWidth, matchMedia */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { URL } from "node:url";

// Run only against an isolated production preview seeded by seed-language-preview.ts.
const [url, passphraseFile, playwrightModule, screenshots] = process.argv.slice(2);
assert.ok(url && passphraseFile && playwrightModule,
  "Usage: node scripts/check-template-editor.mjs <loopback URL> <passphrase file> <Playwright module> [screenshots dir]");
const base = new URL(url);
assert.equal(base.origin, `http://127.0.0.1:${base.port}`, "Use an isolated loopback preview");
const { webkit } = await import(path.resolve(playwrightModule, "index.mjs"));
const passphrase = (await readFile(passphraseFile, "utf8")).trim();
const models = ["viate/gpt-6.2-sol-preview-long-context-reasoning", "viate/gpt-6.1-sol-preview-extended-context"];
const stages = ["确认需求", "开发实现", "等待窗口", "人工可达性验收与发布前多阶段最终复核确认", "ContinuousUnbrokenStageNameForTouchRegression"];
const desktop = [[1920, 1080], [1280, 800]];
const tablet = [[768, 1024], [820, 1180], [1024, 768], [1180, 820]];

async function setup(page, name) {
  await page.goto(new URL("/templates", base).href);
  await page.getByLabel(/^(Language|界面语言)$/).selectOption("zh-CN");
  await page.getByLabel("本机口令").fill(passphrase);
  const [login] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/auth/login")),
    page.getByRole("button", { name: "进入 Folio" }).click(),
  ]);
  assert.ok(login.ok());
  const { csrf } = await login.json();
  const response = await page.request.get("/api/connections");
  assert.ok(response.ok());
  const { connections } = await response.json();
  const connection = connections.find((item) => item.name === "目录夹具");
  assert.ok(connection, "initialize the isolated preview with seed-language-preview.ts");
  const create = await page.request.post("/api/templates", {
    headers: { origin: base.origin, "x-desk-csrf": csrf },
    data: {
      name, catalogConnectionId: connection.id,
      stages: [
        { name: stages[0], kind: "human_only" },
        { name: stages[1], kind: "agent", defaultRejectPosition: 0,
          modelCandidates: models.map((provider) => ({ provider, modeId: "full", thinkingOptionId: "high" })) },
        { name: stages[2], kind: "delay", delaySeconds: 60 },
        { name: stages[3], kind: "human_only" },
        { name: stages[4], kind: "human_only" },
      ],
    },
  });
  assert.ok(create.ok(), await create.text());
  const { template } = await create.json();
  // Only the external Paseo catalog is a fixture. Template reads and writes hit the real server/SQLite.
  await page.route(`**/api/connections/${connection.id}/catalog`, (route) => route.fulfill({ json: {
    providers: [{ id: "viate", modes: [{ id: "full", label: "完整权限" }], models: models.map((model) => ({
      id: model.split("/")[1], thinkingOptions: [{ id: "high", label: "高" }],
    })) }],
    projects: [{ id: "project-preview", name: "预览工作区", rootPath: "/work/folio" }],
  } }));
  await page.reload();
  return template;
}

async function measure(form, touch) {
  return form.evaluate((node, checkTouch) => {
    const issues = [];
    const hosts = [document.documentElement, node.closest(".content"), ...node.querySelectorAll(".console-frame, .stage-box, .template-stage-index")];
    const horizontalExcess = Math.max(...hosts.map((host) => host.scrollWidth - host.clientWidth));
    for (const host of hosts) {
      if (host.scrollWidth > host.clientWidth + 1) issues.push(`${host.className || "document"} ${host.scrollWidth}/${host.clientWidth}px`);
    }
    const targets = [];
    let minHeight = Infinity;
    let minIconWidth = Infinity;
    const frame = node.querySelector(".console-frame")?.getBoundingClientRect();
    const content = node.closest(".content").getBoundingClientRect();
    const controls = [...node.querySelectorAll("button, select, input, textarea, summary, label:has(input:is([type=checkbox],[type=radio]))")];
    for (const element of controls) {
      if (!element.matches("summary") && element.closest("details:not([open])")) continue;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const name = element.getAttribute("aria-label") || element.textContent.trim().slice(0, 30) || element.closest("label")?.textContent.trim().slice(0, 30) || element.localName;
      const inFrame = element.closest(".console-frame") ? frame : null;
      const editor = element.closest(".stage-box")?.getBoundingClientRect();
      const left = Math.max(0, content.left, inFrame?.left ?? 0, editor?.left ?? 0);
      const right = Math.min(innerWidth, content.right, inFrame?.right ?? innerWidth, editor?.right ?? innerWidth);
      if (rect.left < left - 1 || rect.right > right + 1) issues.push(`outside: ${name} (${rect.left}…${rect.right} vs ${left}…${right})`);
      if (element.matches("input:is([type=checkbox],[type=radio])")) continue;
      for (const [other, bounds] of targets) {
        if (rect.left < bounds.right && rect.right > bounds.left && rect.top < bounds.bottom && rect.bottom > bounds.top) {
          issues.push(`overlap: ${name} / ${other}`);
        }
      }
      targets.push([name, rect]);
      if (element.matches(".candidate-ops button") || (element.matches("button") && element.textContent.trim().length === 1)) {
        minIconWidth = Math.min(minIconWidth, rect.width);
        if (checkTouch && rect.width < 44) issues.push(`narrow target: ${name} ${rect.width}px`);
      }
      minHeight = Math.min(minHeight, rect.height);
      if (checkTouch && rect.height < 44) issues.push(`short target: ${name} ${rect.height}px`);

      // Scroll on the vertical axis only. Hit-test from the actual control center, not just computed size.
      const scroller = node.closest(".content");
      const initialTop = scroller.scrollTop;
      scroller.scrollTop += (rect.top + rect.bottom - content.top - content.bottom) / 2;
      const center = element.getBoundingClientRect();
      const hit = document.elementFromPoint((center.left + center.right) / 2, (center.top + center.bottom) / 2);
      scroller.scrollTop = initialTop;
      if (!element.matches(":disabled") && !element.contains(hit)) issues.push(`covered: ${name} (${hit?.className ?? "offscreen"})`);
    }
    const selected = node.querySelector(".template-stage-index [aria-pressed=true]");
    if (selected) {
      for (const button of selected.parentElement.children) {
        if (button.scrollWidth > button.clientWidth + 1) issues.push(`index label overflow: ${button.textContent}`);
      }
    }
    return { issues, minHeight, minIconWidth: Number.isFinite(minIconWidth) ? minIconWidth : null, controls: targets.length, horizontalExcess };
  }, touch);
}

await test("production WebKit: template editor geometry and touch editing", async (t) => {
  const browser = await webkit.launch();
  try {
    for (const [width, height] of [...desktop, ...tablet, [390, 844], [375, 844], [961, 800]]) {
      const touch = tablet.some(([w]) => w === width) || width <= 390;
      await t.test(`${width}×${height} ${touch ? "touch" : "fine pointer"}`, async (t) => {
        const page = await browser.newPage({ baseURL: base.origin, viewport: { width, height }, hasTouch: touch, locale: "zh-CN" });
        page.setDefaultTimeout(5000);
        const press = (control) => touch ? control.tap() : control.click();
        const button = (name) => page.getByRole("button", { name, exact: true });
        const name = `平板编辑夹具 ${width}`;
        const shot = async (scene) => {
          if (screenshots) await page.screenshot({ path: path.join(screenshots, `${width}-${scene}.png`) });
        };
        try {
          const template = await setup(page, name);
          assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), touch);
          const open = async () => {
            await press(page.getByRole("button", { name: `${name} 5 个阶段` }));
            await press(button("编辑模板"));
          };
          await press(page.getByRole("button", { name: `${name} 5 个阶段` }));
          await button("编辑模板").waitFor();
          await shot("readonly");
          await press(button("编辑模板"));
          const form = page.locator("form").filter({ has: page.getByLabel("阶段索引") });
          const index = form.getByLabel("阶段索引");
          const stageName = form.getByLabel("阶段名称");
          const selectStage = async (i) => {
            const item = index.getByRole("button").nth(i);
            await press(item);
            assert.equal(await stageName.inputValue(), stages[i]);
            assert.equal(await item.getAttribute("aria-pressed"), "true");
          };
          const measureState = async (state) => {
            const result = await measure(form, touch);
            t.diagnostic(`${state}: overflow=${result.horizontalExcess}px; min height=${result.minHeight}px; min icon width=${result.minIconWidth ?? "–"}; controls=${result.controls}`);
            return result.issues.map((issue) => `${state}: ${issue}`);
          };
          await selectStage(1);
          await form.locator(".candidate-row input").nth(5).waitFor();
          const issues = await measureState("free text");
          await shot("text");
          await press(button("拉取可用模型"));
          await form.getByLabel("模型 2", { exact: true }).locator("option", { hasText: models[1] }).waitFor({ state: "attached" });
          assert.deepEqual(await form.locator(".candidate-row select").evaluateAll((fields) => fields.map((el) => el.value)),
            [models[0], "full", "high", models[1], "full", "high"]);
          await form.locator(".candidate-row").first().scrollIntoViewIfNeeded();
          await shot("catalog");
          issues.push(...await measureState("catalog"));
          // Fail on the actual regressions, before attempting interactions on clipped controls.
          assert.deepEqual(issues, []);
          const advanced = form.locator(".stage-advanced summary");
          await press(advanced);
          const reject = form.getByLabel("默认打回目标");
          await reject.scrollIntoViewIfNeeded();
          assert.equal(await reject.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const stage = el.closest(".stage-box").getBoundingClientRect();
            return rect.bottom <= stage.bottom && rect.bottom <= innerHeight && rect.top >= 0;
          }), true);
          await reject.selectOption({ label: "不指定" });
          assert.equal(await reject.inputValue(), "");
          await reject.selectOption({ label: `1. ${stages[0]}` });
          assert.deepEqual(await measureState("advanced"), []);
          await shot("advanced");
          await press(advanced);
          assert.equal(await reject.isVisible(), false);

          for (const i of [0, 4, 3, 2]) await selectStage(i);
          await selectStage(3);
          await form.getByLabel("评审说明").waitFor();
          assert.deepEqual(await measureState("human_only"), []);
          await shot("human");
          await selectStage(2);
          for (const [target, field] of [["相对延时", "单位"], ["绝对时间点", "等待至的 ISO 时间"], ["每日固定时刻", "时区"]]) {
            await press(form.getByText(target, { exact: true }));
            await form.getByLabel(field).waitFor();
            assert.deepEqual(await measureState(target), []);
          }
          await press(form.getByText("相对延时", { exact: true }));
          const save = button("保存模板");
          await save.evaluate((el) => {
            const content = el.closest(".content");
            content.scrollTop = content.scrollHeight;
          });
          assert.equal(await save.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 1));
          }), true, "save remains above the fixed mobile navigation at the scroll limit");
          await shot("footer");

          if (width === 768 || width === 1024) {
            const renamed = `触屏改名 ${width}`;
            await selectStage(3);
            await stageName.tap();
            await stageName.fill(renamed);
            assert.equal(await index.locator("[aria-pressed=true] strong").textContent(), renamed);
            await button("上移").tap();
            const expected = [stages[0], stages[1], renamed, stages[2], stages[4]];
            assert.deepEqual(await index.locator("strong").allTextContents(), expected);
            assert.equal(await stageName.inputValue(), renamed);
            assert.equal(await index.getByRole("button").nth(2).getAttribute("aria-pressed"), "true");
            const [saved] = await Promise.all([
              page.waitForResponse((response) => response.url().endsWith(`/api/templates/${template.id}`) && response.request().method() === "PATCH"),
              save.tap(),
            ]);
            assert.ok(saved.ok(), await saved.text());
            await button("编辑模板").waitFor();
            await page.reload();
            await open();
            assert.deepEqual(await index.locator("strong").allTextContents(), expected);
            await index.getByRole("button").nth(2).tap();
            assert.equal(await stageName.inputValue(), renamed);
          }

          if (width === 1920 || width === 1280 || width === 390) {
            const response = await page.request.get("/api/tasks", { params: { q: "混合语言" } });
            assert.ok(response.ok());
            const { tasks } = await response.json();
            assert.equal(tasks.length, 1);
            await page.goto(`/tasks/${tasks[0].id}`);
            const pipeline = page.locator(".detail-page .console-frame");
            await pipeline.locator(".console-top").scrollIntoViewIfNeeded();
            await pipeline.locator(".console-body h3").waitFor();
            await shot("pipeline");
            for (const [route, heading] of [["/events", "外部事件"], ["/schedules", "定时任务"], ["/hosts", "宿主机与令牌"]]) {
              await page.goto(route);
              await page.getByRole("heading", { name: heading, exact: true }).waitFor();
              await shot(route.slice(1));
            }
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
