# 安装与 Paseo 接入

[English](setup.md) · [返回中文 README](../README.zh-CN.md) · [部署与配置](deployment.zh-CN.md)

本手册汇总完整的安装选项、本机 Paseo 静默探测与配对流程、日常 CLI 命令、同名 `folio` 共存、源码开发与工作台基础用法。

## 环境要求与 Node.js 版本

`package.json` 声明 `engines.node` 为 `>=22.14.0 <23 || >=24.0.0 <25 || >=26.0.0`，根目录 `.node-version` 固定为 `24`：

- **Node.js 24（推荐，当前 LTS）**
- **Node.js 22.14.0+** 且低于 23（`better-sqlite3` 13 需要 Node-API 10，22.13 不够）
- **Node.js 26 或更新**

不支持 Node.js 23 和 25。若安装器需要补装缺失的 Paseo CLI，22.x 分支至少要求 **Node.js 22.16+**（或 24.x / 26+）。

- **macOS、Linux 和 WSL2：** 需要 Bash、`curl`、`tar` 和自带 npm 的 Node.js。如果 `better-sqlite3` 没有可用预编译库，还需 C++ 编译工具链与 Python 3（macOS 安装 Xcode Command Line Tools；Linux 安装 `python3`、`make`、`g++`）。
- **原生 Windows：** Windows 10 1809+ 或 Windows 11（x64 或 arm64）、PowerShell 5.1 或 7+，以及自带 npm 的 Node.js。
- **仅装 CLI 模式（`FOLIO_CLI_ONLY=1`）：** 仅需符合上表 `engines.node` 的 Node.js，跳过 npm、SQLite/Windows 原生模块、前端构建与本机 Paseo 探测安装。

## macOS、Linux 和 WSL2

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

仅安装零依赖远程命令行（`folio tool`、`folio attachment`、`--version`、`--help`），跳过 `node_modules`、原生编译、前端构建与 Paseo 检查：

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | FOLIO_CLI_ONLY=1 bash
```

- **仅装 CLI 模式：** 仅精确值 `FOLIO_CLI_ONLY=1` 生效；只落盘 `package.json`、`cli/folio.mjs` 与 `cli/folio`，即使设置 `FOLIO_INSTALL_PASEO=1` 亦跳过 Paseo 检查，调用 `start`/`status`/`stop`/`passphrase` 时给出清晰中文提示并指引完整安装。去掉 `FOLIO_CLI_ONLY` 重跑安装器即可与完整本机站点版双向切换。
- **版本固定：** 默认安装最新正式 [GitHub Release](https://github.com/AchanYao/folio/releases)（尚无正式发布时自动回退到 `main`）。可设置 `FOLIO_VERSION=v1.0.0`（或 `1.0.0`）指定版本标签（标签不存在时直接报错不回退），或通过 `FOLIO_REF` / `FOLIO_ARCHIVE_URL` 指定分支或归档地址。
- **路径与升级：** 脚本在 `~/.local/share/folio`（若设置了 `XDG_DATA_HOME` 则为 `$XDG_DATA_HOME/folio`）下构建 Folio，并将 `folio` 链接到 `~/.local/bin`（`FOLIO_BIN_DIR`）。没有冲突且该目录不在 `PATH` 时，会提示如何在当前终端末尾追加目录，不会修改 shell 配置。重跑同一安装器即可升级或重装，不删除用户数据；停止并重启运行中的站点即可切换版本。
- **本机 Paseo 探测：** 安装 Folio 后，脚本只探测、不执行任何找到的二进制：
  - `PATH` 上的可执行文件 `paseo`（WSL2 会跳过 Windows 的 `drvfs` 或 `9p`/`drvfs` 挂载目录，避免把 Windows 侧的 Paseo 当成已装）；
  - `~/.local/bin/paseo` 与 npm 全局 `paseo`；
  - 完整的 Desktop 安装（macOS 的 `/Applications/Paseo.app` 或 `~/Applications/Paseo.app`；Linux 的 `/opt/Paseo` 或 `/usr/bin/Paseo`）。
  已安装的 Desktop 或 CLI（无论运行还是停止）均原样保留，即使设置了 `FOLIO_INSTALL_PASEO=1`。残缺安装或非空 Paseo 数据目录（`~/.paseo`，或已设置的 `PASEO_HOME`）不算未安装：安装器以 `paseo-detect` 非零退出，不提问、不安装，已装 Folio 仍可用。
- **可选补装 Paseo CLI：** 确认未安装后，安装器在控制终端（`/dev/tty`，默认**不装**）询问是否执行 `npm install -g @getpaseo/cli`。回答 `y` 或 `yes` 才安装；空回车、`n`、`no`、其他文本或 EOF 跳过并退出 `0`。管道安装（`curl ... | bash`）或重定向 stdin 不算回答。无控制终端时不挂起、不安装，除非 `FOLIO_INSTALL_PASEO=1`（唯一的非交互同意，且只在确认未安装后生效；`0`、`true`、`yes` 都不算同意）。`FOLIO_SKIP_PASEO_SETUP=1` 跳过探测、提问和安装，并优先于 `FOLIO_INSTALL_PASEO=1`。Node.js 22.16+ 下限只在即将补装时检查。失败时非零退出，标明 `paseo-detect` 或 `paseo-install`，不回显 npm 原始输出，已装 Folio 仍可用。Ctrl+C 不安装并非零退出。安装器不会启动或改写 Paseo、不修改 shell 配置，也不添加 Folio 宿主机。npm 全局 bin 不在 `PATH` 时，按终端提示添加。
- **手动连接：** 打开 Paseo Desktop 或执行 `paseo daemon start`。运行 `folio start` 并登录后，在「宿主机 → 添加宿主机」填写本机环回 WebSocket 地址并点「测试连接」。

## 原生 Windows（无需 WSL）

`better-sqlite3` 自带 Windows x64/arm64 预编译库；若加载失败，优先试对应架构的 Node.js 24。一键脚本不会编译 SQLite，装好工具再重跑也不会触发编译。

如需手动构建，先安装 Visual Studio C++ Build Tools（使用 C++ 的桌面开发）和 Python 3，再在 Folio 源码目录依次运行（此操作不会更新一键安装版）：

```powershell
npm ci --include=dev --ignore-scripts
npm exec --package=node-gyp -- node-gyp rebuild --directory node_modules/better-sqlite3 --force_build=1
npm run build
npm start
```

用普通 Windows 用户打开 PowerShell，运行：

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

仅安装零依赖远程命令行（`folio tool`、`folio attachment`、`--version`、`--help`），跳过 npm、`node_modules`、原生编译、前端构建与 Paseo 检查：

```powershell
$env:FOLIO_CLI_ONLY='1'; irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

- **仅装 CLI 模式：** 仅精确值 `FOLIO_CLI_ONLY=1` 生效；只落盘 `package.json`、`cli\folio.mjs` 与 `cli\windows-launch.mjs`，完整保留 `folio.cmd` 冲突保护与 `HKCU` 用户 `PATH` 追加规则，并忽略 `FOLIO_INSTALL_PASEO=1`。清除 `FOLIO_CLI_ONLY` 后重跑安装器即可切换回完整本机站点版。
- **路径与升级：** 默认安装最新正式 [GitHub Release](https://github.com/AchanYao/folio/releases)（尚无正式发布时回退到 `main`），同样支持 `FOLIO_VERSION`、`FOLIO_REF` 与 `FOLIO_ARCHIVE_URL`。构建在 `%LOCALAPPDATA%\Folio`（`FOLIO_INSTALL_DIR`），`folio.cmd` 放在 `%LOCALAPPDATA%\Folio\bin`（`FOLIO_BIN_DIR`）。仅追加到当前**用户** `PATH`，不改机器 `PATH` 或 shell 配置；从「开始」菜单新开终端，或按提示追加到当前 PowerShell/cmd。设置 `FOLIO_SKIP_USER_PATH=1` 可跳过写入。
- **数据目录：** 日常数据独立保存在 `%USERPROFILE%\.folio\data`。`--data-dir` 优先于 `DESK_DATA_DIR`，再到 `FOLIO_HOME\data`。自定义目录请使用当前用户专用的本地 NTFS 目录；CLI 会拒绝不安全的 ACL 且不修改既有权限。重复运行安装器即可升级或重装：运行中的站点继续用旧版本，直到执行 `folio stop` 和 `folio start`；数据库、口令、连接和附件全部保留。
- **本机 Paseo 探测：** 检查 `PATH`、npm 全局目录、已知 Desktop 安装位置与卸载记录，以及本机 Paseo 数据目录（`%USERPROFILE%\.paseo` 和设置的 `PASEO_HOME`），不执行找到的程序。已安装的 Desktop 或 CLI（运行或停止）原样保留，即使设置了 `FOLIO_INSTALL_PASEO=1`。残缺安装或数据痕迹（例如损坏的 `paseo.pid`）以 `paseo-detect` 非零退出，不提问，保留已装 Folio。确认未安装后，在真实控制台（`CONIN$` / `CONOUT$`，默认**不装**）询问是否执行 `npm install -g @getpaseo/cli`；回答 `y` 或 `yes` 才安装，空回车、`n`、`no`、其他文本或 EOF 跳过并退出 `0`。管道输入（`irm ... | iex` 或 `echo y |`）不算回答。无控制台时不挂起、不安装，除非 `FOLIO_INSTALL_PASEO=1`（仅在确认未安装后生效）。`FOLIO_SKIP_PASEO_SETUP=1` 跳过全部探测与安装并优先于前者。22.x 的 22.16、24.x 或 26+ 仅在补装时要求。失败时标明 `paseo-detect` 或 `paseo-install` 非零退出，隐藏 npm 原始输出，保留 Folio。Ctrl+C 不安装并非零退出。不会启动或改写 Paseo 或添加 Folio 宿主机。npm 全局目录不在 `PATH` 时按提示添加。
- **手动连接：** 打开 Paseo Desktop 或执行 `paseo daemon start`。运行 `folio start` 登录后，在「宿主机 → 添加宿主机」填写实际环回 WebSocket 地址（例如配置确实使用该端口时的 `ws://127.0.0.1:6767/ws`），点击「测试连接」。需要密码时只填在单独的密码栏。若失败，请确认 Paseo 正在运行、核对端口与密码，并使用环回 TCP 监听（而非仅命名管道）。

## 接入真实 Paseo

[Folio 操作 Skill](../skills/folio/SKILL.md) 随产品维护，可在源码目录之外使用。完整站点安装和仅装 CLI 均不改动全局 Skill。

| | 示例 `npm run demo` | 日常库连真实 Paseo |
| --- | --- | --- |
| 数据 | `data/demo` | `data/desk` 或 `DESK_DATA_DIR` |
| 口令 | 固定 `demo-owner` | 默认未设置，可用 `folio passphrase` 管理 |
| 页面 | 顶部示例提示条，代理目录为空 | 没有示例提示条 |
| 守护进程 | 不连接，也不会伪造会话 | 连接你自己的 Paseo 守护进程 |

本机直连文档建议端点为 `ws://127.0.0.1:6767/ws`（<https://paseo.sh/docs/sdk>，及 `@getpaseo/client@0.22.4` 说明）。端口和密码以实际机器为准；官方客户端启动方式为 `npx @getpaseo/cli`。

其他设备走 Paseo relay。配对链接解析和中继 WebSocket 地址来自 `@getpaseo/protocol@0.22.4`（`parseConnectionOfferFromUrl`、`parseRelayConnectionUri`、`buildRelayWebSocketUrl`），并将 `e2ee.daemonPublicKeyB64` 交给 `createPaseoClient`。

1. 确认 Paseo 守护进程已经在监听，并记下自定义端口或密码。
2. 启动 Folio 并登录日常库（不要用示例模式）。
3. 打开「宿主机」添加一条连接：
   - **本机守护进程：** `ws://` 或 `wss://`，主机只能是 `127.0.0.1`、`localhost` 或 `::1`，路径以 `/ws` 结尾。不要把密码写进 URL。
   - **其他设备：** 先在对方设备启用 relay（`paseo daemon pair`，或桌面端「配对设备」里的 Enable relay），粘贴完整配对链接，也接受 `relay://主机:端口/会话?key=...`。Folio 用链接中的公钥做端到端加密，不会改去直连公网地址。
4. 「测试连接」成功仅表示探测读到了目录，尚未开始长期观察。
5. 点击「开始观察」后，会话来自 `client.agents.list` 与后续 `agent_update` 事件。

**三层连接状态：**

- **传输：** `idle` / `connecting` / `connected` / `disconnected` / `disposed`
- **快照：** 实时，或上次观察留下的过期快照
- **执行：** `running` 且有 `activeTurn` 才是正在执行。断线后原先的 running 变为「执行未确认」，不是心跳正常。

公开的 `PaseoClient` 不返回守护进程版本；连上仅表示 `@getpaseo/client@0.22.4` 握手通过。连接失败会区分地址拒绝连接、认证失败、守护进程缺少当前 SDK 能力及握手超时（缺少能力或需更新宿主时显示脱敏的 SDK 错误原文片段）。

断线后 SDK 的 `reconnect.enabled` 会重连并重新拉取目录。等待中的回合丢失结果时记为「结果未知」，不会自动重发；进程重启时，未确认的派发同样改成未知。

可保存多条命名连接（每台设备一条）。守护进程密码和中继配对钥匙按连接保存在 `secrets.json`，不回给浏览器。改端点或更换配对钥匙会清空旧快照；清掉密码不会删掉配对钥匙。

## 日常 CLI 命令与口令管理

在任意目录运行：

```bash
folio start
folio status
folio stop
```

- `folio start` 默认在后台监听 <http://127.0.0.1:47321>。全新站点不设口令，打开打印的地址即可进入。升级保留已有口令，即使旧 `owner-passphrase.txt` 已丢失。
- 站点未运行时，`folio status` 返回退出码 `1`。
- `folio stop` 通过私有本机套接字或已鉴权的 Windows 命名管道通知受管实例关闭。启动中或无响应时会报错，不按 PID 强杀进程；可稍后重试或查看日志路径。
- **参数与优先级：** `--port 47322`、`--host`（环回地址）、`--foreground`（`-f`，前台运行至 Ctrl+C）、`--data-dir`。这些参数分别覆盖 `DESK_PORT`、`DESK_BIND`、`DESK_DATA_DIR`；`FOLIO_HOME` 将默认目录改为 `$FOLIO_HOME/data`。自定义目录时 `status` 和 `stop` 需传同一 `--data-dir`（或保持 `DESK_DATA_DIR`）。每个数据目录只允许一个受管实例；端口被占用时直接报错，不停止既有服务。
- **口令管理：** 使用 `folio passphrase set`、`clear`、`status`（自定义目录时传同一 `--data-dir`）。`set` 隐藏输入并二次确认；自动化通过 `--stdin` 从密钥源传一行，切勿放进命令参数。修改无需重启，立即失效所有浏览器会话、移除遗留 `owner-passphrase.txt`，且不落盘明文口令。
- **版本查看：** 正式发布见 [GitHub Releases](https://github.com/AchanYao/folio/releases)，运行态可通过 `folio --version`、`GET /health`、`GET /api/meta` 或「设置 → 关于」查看。

## 与另一套 `folio` 共存

- 目标命令目录已有非本安装管理的同名命令时，安装器拒绝覆盖；请设置 `FOLIO_BIN_DIR` 指向独立目录后重装。
- 若 `PATH` 中存在另一套 `folio`，安装器会打印冲突路径和本安装完整路径。可用 `which -a folio`（macOS/Linux）、`Get-Command folio -All`（PowerShell）或 `where.exe folio`（cmd）核对解析顺序。安装器不重排 `PATH`，也不执行另一套命令。
- PyPI 的 `folio-cli` 同样使用 `~/.folio` 与 `FOLIO_HOME`。共存时请为 `start`、`status`、`stop` 一致传入 `--data-dir`，或分别设置 `DESK_DATA_DIR` / `FOLIO_HOME`。
- npm 的 `folio` 包名已被占用。本仓库的 `private: true` 仅用于阻止误发到 npm，不改变 [MIT](https://github.com/AchanYao/folio/blob/main/LICENSE) 许可；各依赖保持自身许可证，制作部署镜像时须保留第三方许可证。

## 源码开发与隔离示例

运行隔离示例（不连接真实 Paseo，不写日常库）：

```bash
npm ci
npm run demo
```

浏览器打开 <http://127.0.0.1:47321>，口令为 `demo-owner`。

- 数据位于 `data/demo`，与 `data/desk` 分开。`DESK_DEMO=1` 指向的路径不含 `demo` 段时会拒绝启动。
- 顶部示例提示条：**示例数据 · 未连接真实 Paseo · 不会写入日常数据库**。
- 内置两个示例项目（其中一个提到 X 和抖音仅作看板示例，非产品逻辑）。名称、链接和任务均为种子数据，示例口令独立于日常口令。
- 代理目录保持为空直到连上真实 Paseo；空状态不是心跳。

从源码运行日常本机模式：

```bash
npm run dev
```

监听 `127.0.0.1:47321`，数据在 `data/desk`，无示例提示条。源码仓管理口令可用 `npx tsx cli/folio.ts passphrase set --data-dir data/desk`（`clear` / `status` 同参数）。Paseo 密码单独保存在 `data/desk/secrets.json`，不回给浏览器。

不使用 Vite 热更新时：

```bash
npm run build
npm start
```

没有 `DESK_CONTAINER=1` 时，`DESK_BIND=0.0.0.0` 会直接退出。全量验证命令：

```bash
npm run check
```

依次执行架构检查、类型检查、lint、测试与前端构建。贡献规则与布局检查脚本见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 工作台基础操作

- **界面语言：** 在桌面端侧栏底部（或窄屏「管理」弹窗）通过「界面语言」切换简体中文与 English。登录页优先用已保存选择，其次浏览器语言偏好，无匹配时默认 English。工作台界面与提示随之切换，任务内容和活动记录保持原文；前端未构建时 503 页面按浏览器偏好显示。
- **外观与侧栏：** 「界面语言」旁的月亮/太阳按钮切换深色与明亮模式（保存于浏览器并用于登录页；未手选则跟随系统外观）。桌面端点击「Folio」旁的按钮可将侧栏收起为图标栏（退出登录仍保留）；窄屏保留底部导航。
- **首次引导：** 仅在没有自建项目、且当前浏览器未完成或跳过引导时出现在「总览」页；确认在线 Paseo 宿主机后一键生成并启动初始化任务。跳过后不再显示，手动新建项目/任务及项目区初始化入口始终保留。
- **直链、动效与任务详情：** 主页面与任务详情地址均可直接收藏或分享（登录或刷新后保留目标，不含筛选条件与详情标签页）。系统开启「减少动态效果」后跳过短过渡（主题切换及关闭弹窗/搜索始终即时）。任务说明与验收标准在详情页直接展示（宽屏在操作区旁，窄屏在下方），可在「属性 → 编辑属性」修改。
- **依赖、「已结单」列与收件箱：** 在「关联」页用「被阻塞」或「阻塞」等待前置阶段或整单完成（两端均可改解锁条件，建立依赖不启动未启动任务），看板与列表支持「只看等前置」。看板「已结单」列合并已完成与已关闭并预览最近 5 条，「查看全部」在列表回查匹配历史且保留其他筛选。「总览 → 需要你处理」显示等待时长、当前阶段/会话、打回风险与下游影响，支持按「优先级」、「等最久」或「阻塞最多」排序（也可从看板/列表工具条「需要我处理 (N)」跳转）。
