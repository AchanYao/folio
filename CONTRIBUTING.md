# 参与 Folio

Folio 以 [MIT](LICENSE) 许可发布，版权归 Folio contributors。

## 环境

- Node.js 不要按「22 或更新」来装。`package.json` 的 `engines.node` 是 `>=22`，锁文件的交集更窄：22 这条线最低 22.13（eslint 10），另外接受 Node 24 和 26 及以上。vitest 5 不支持 23 和 25。推荐当前 Node 24 LTS。`@getpaseo/client@0.17.1` 使用全局 `WebSocket`。
- 干净安装用 `npm ci`。不要用会改写 `package-lock.json` 版本或 `integrity` 的命令去升级依赖。
- 锁文件里的 tarball 地址是 `https://registry.npmjs.org/...`。不要改成镜像站。
- 提交前运行 `npm run check`（类型检查、lint、测试、前端构建）。CI 做同样的两步：`npm ci`，然后 `npm run check`。

## 示例库和日常库

- `npm run demo` 只写路径里带 `demo` 的目录（默认 `data/demo`），口令是 `demo-owner`。页面红条表示没有连接真实 Paseo。
- `npm run dev` 使用 `data/desk`，全新目录不生成口令。若需验证登录，使用隔离目录并用 `folio passphrase set` 显式设置；不要提交口令或贴到 issue。
- `data/`、`.env`、令牌、Paseo 密码和配对链接都不要进仓库。

## 改动范围

- 改工作流、Paseo、MCP、附件或验收前，先核对对应测试与 [AGENTS.md](AGENTS.md) 中的行为约束。
- 调整界面后检查桌面和窄屏。文案沿用现有界面的简短中文。
- 测试放在 `tests/`。需要 DOM 的文件在首行写 `// @vitest-environment happy-dom`。
- 不要放宽已有断言来迁就改动。测试里的主机名用 `example` 域名，不要写真实部署域名或绝对家目录。

## 提交说明

说明行为变化，以及实际跑过的检查。不要把密钥、截图里的口令或本机路径带进提交。

安全问题不要开公开 issue。先看 [SECURITY.md](SECURITY.md)：私人报告入口可用是前提，本仓库不提供个人联系方式。
