# 参与 Folio

Folio 以 [MIT](LICENSE) 许可发布，版权归 Folio contributors。

## 环境

- Node.js 请按 `package.json` 的 `engines.node`（`>=22.14.0 <23 || >=24.0.0 <25 || >=26.0.0`）安装：22 这条线最低 22.14（`better-sqlite3` 13 需要 Node-API 10，高于 eslint 10 的 22.13），另外接受 Node 24 和 26 及以上。vitest 5 不支持 23 和 25。仓库根目录 `.node-version` 固定推荐当前 Node 24 LTS。`@getpaseo/client@0.22.4` 使用全局 `WebSocket`。
- 干净安装用 `npm ci`。不要用会改写 `package-lock.json` 版本或 `integrity` 的命令去升级依赖。
- 锁文件里的 tarball 地址是 `https://registry.npmjs.org/...`。不要改成镜像站。
- 提交前运行 `npm run check`（仓库卫生检查、架构检查、类型检查、lint、测试、前端构建）。CI 做同样的两步：`npm ci`，然后 `npm run check`。如需在本机补充私有敏感词规则，可配置被忽略的 `.folio-hygiene.local.json`、`~/.folio/hygiene-private.json` 或环境变量 `FOLIO_HYGIENE_LOCAL_RULES`（如 `{ "version": 1, "rules": [{ "id": "private-host", "terms": ["ExampleHost"] }] }`，切勿提交真实词表）。

## 示例库和日常库

- `npm run demo` 只写路径里带 `demo` 的目录（默认 `data/demo`），口令是 `demo-owner`。页面顶部示例提示条表示没有连接真实 Paseo。
- `npm run dev` 使用 `data/desk`，全新目录不生成口令。若需验证登录，使用隔离目录并用 `folio passphrase set` 显式设置；不要提交口令或贴到 issue。
- `data/`、`.env`、令牌、Paseo 密码和配对链接都不要进仓库。

## 改动范围

- 改工作流、Paseo、MCP、附件或验收前，先核对对应测试与 [AGENTS.md](AGENTS.md) 中的行为约束。
- 改变 Agent 操作方式时，同次修改和独立审查 [Folio Skill](skills/folio/SKILL.md) 的相关指引、引用与示例；无关变更不要求改 Skill。只改 Skill 也跑主 CI。`tests/folio-skill-contract.test.ts` 验证包内引用、真实 CLI、工具权限与附件路由；独审另查示例周边文义，例如正确的阶段首读旁仍写「一律显式传 `taskId`」不能放行。修改 Windows 编码或输入示例时，用原生 Windows PowerShell 5.1 和隔离服务验证多行中文 JSON 经 stdin 到达 CLI，不对线上发测试写请求。
- 调整界面后检查桌面和窄屏。文案沿用现有界面的简短中文。布局脚本的触发和跑法见下方「布局检查」。
- 测试放在 `tests/`。需要 DOM 的文件在首行写 `// @vitest-environment happy-dom`。
- 不要放宽已有断言来迁就改动。测试里的主机名用 `example` 域名，不要写真实部署域名或绝对家目录。

## 布局检查

`scripts/` 里有 7 个布局检查。它们不在 `npm run check` 里。CI 只跑 `npm ci` 和 `npm run check`，也不跑这些脚本。Playwright 不是本仓库依赖，不要把它写进 `package.json` 或锁文件。

评估结论：不提供 `check:layout` 或其他 npm 入口，也不接入 CI。这 7 个脚本要 5 套互不兼容的隔离预览，还要调用方自己的 Playwright 模块路径；验收和模板编辑会改库。合成一条命令要同时管这 5 套数据和两个浏览器引擎，比按改动单跑更容易跑错库，也进不了主检查。界面改完只跑受影响的那一个。脚本若因界面演进失败，记下断言再决定改界面还是改脚本；不要为了变绿把它们接进 CI。

改这些区域时跑对应脚本。最后一个参数是可选截图目录，不需要就省略。地址必须是 `http://127.0.0.1:<端口>/`。

- 任务详情的验收证据和核对清单：`scripts/check-acceptance-layout.mjs`（Chromium；可选 `PLAYWRIGHT_CHROME_CHANNEL`）
- 详情「附件与产物」：`scripts/check-attachment-layout.mjs`（Chromium）
- 顶栏搜索框的图标、占位和清除按钮：`scripts/check-search-layout.mjs`（Chromium）
- 顶栏搜索浮层打开后，语言、主题、GitHub 和操作按钮仍可点：`scripts/check-topbar-search-popover.mjs`（Chromium 和 WebKit）。[docs/ui-review-checklist.md](docs/ui-review-checklist.md) 也指向这个脚本
- 任务看板的列、已结单预览、筛选和返回焦点：`scripts/check-board-layout.mjs`（Chromium 和 WebKit）
- 任务列表的状态胶囊和窄屏列：`scripts/check-task-list-layout.mjs`（Chromium 和 WebKit）
- 流程模板编辑器，并顺带看详情流水线、`/events`、`/schedules`、`/hosts`：`scripts/check-template-editor.mjs`（WebKit）

准备：先 `npm run build`。脚本打的是生产预览，不是 `npm run dev`。自己安装 Playwright，并下好上面列出的浏览器。模块目录（含 `index.mjs` 的那一层）作为参数传入。不要在本仓库执行会改 `package.json` 或 `package-lock.json` 的安装。数据目录放在仓库外。跑完停掉预览并删掉临时目录。

附件和搜索框可以先后打同一份无口令语言预览。模板编辑会创建并修改模板，必须另建一份同样的种子，不要和只读脚本共用。

```bash
DESK_DATA_DIR=<仓库外空目录> npx tsx scripts/seed-language-preview.ts
DESK_DATA_DIR=<同一目录> DESK_PORT=<空闲端口> npm start
node scripts/check-attachment-layout.mjs http://127.0.0.1:<端口>/ <Playwright 模块目录>
node scripts/check-search-layout.mjs http://127.0.0.1:<端口>/ <Playwright 模块目录>
```

```bash
DESK_DATA_DIR=<另一仓库外空目录> npx tsx scripts/seed-language-preview.ts
DESK_DATA_DIR=<另一目录> DESK_PORT=<空闲端口> npm start
node scripts/check-template-editor.mjs http://127.0.0.1:<端口>/ <Playwright 模块目录>
```

模板脚本要求这份库没有口令，并且存在名为「目录夹具」的连接。`seed-language-preview.ts` 会准备好。

验收证据会登录并改库。种子库本来没有口令。`folio passphrase set` 会删掉旧的 `owner-passphrase.txt`，所以要在设置之后把同一临时口令写回该文件；脚本只读这个文件，不要把口令写进仓库或 issue。

```bash
FOLIO_PREVIEW_EVIDENCE=1 DESK_DATA_DIR=<仓库外空目录> npx tsx scripts/seed-language-preview.ts
printf '%s\n' '<临时口令>' | npx folio passphrase set --data-dir <同一目录> --stdin
printf '%s\n' '<临时口令>' > <同一目录>/owner-passphrase.txt
DESK_DATA_DIR=<同一目录> DESK_PORT=<空闲端口> npm start
node scripts/check-acceptance-layout.mjs http://127.0.0.1:<端口>/ <同一目录> <Playwright 模块目录>
```

看板种子要求目录已经存在、为空，且在仓库外。

```bash
mkdir <仓库外空目录>
DESK_DATA_DIR=<仓库外空目录> npx tsx scripts/seed-board-preview.ts
DESK_DATA_DIR=<同一目录> DESK_PORT=<空闲端口> npm start
node scripts/check-board-layout.mjs http://127.0.0.1:<端口>/ <Playwright 模块目录>
```

任务列表的目录最后一级必须叫 `demo`。口令是示例库的 `demo-owner`。

```bash
mkdir -p <仓库外>/demo
DESK_DATA_DIR=<仓库外>/demo npx tsx scripts/seed-task-list-preview.ts
DESK_DEMO=1 DESK_DATA_DIR=<仓库外>/demo DESK_PORT=<空闲端口> npm start
node scripts/check-task-list-layout.mjs http://127.0.0.1:<端口>/ <Playwright 模块目录>
```

顶栏搜索浮层不用种子脚本。`DESK_DEMO=1` 启动时会在数据目录写入 `owner-passphrase.txt`（口令仍是 `demo-owner`）。路径里要有一级名为 `demo` 的目录。

```bash
mkdir -p <仓库外>/demo
DESK_DEMO=1 DESK_DATA_DIR=<仓库外>/demo DESK_PORT=<空闲端口> npm start
node scripts/check-topbar-search-popover.mjs http://127.0.0.1:<端口>/ <仓库外>/demo/owner-passphrase.txt <Playwright 模块目录>
```

## 提交说明

说明行为变化，以及实际跑过的检查。不要把密钥、截图里的口令或本机路径带进提交。

安全问题不要开公开 issue。先看 [SECURITY.md](SECURITY.md)：私人报告入口可用是前提，本仓库不提供个人联系方式。
