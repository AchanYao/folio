# Folio

[English](README.md)

Folio（案牍）是本机上的人和多个编码代理共用的任务台。任务可以走由 Agent、纯人工和定时等待组成的线性流程。人在界面上启动、通过、打回和验收，Folio 按流程配置推进和结单。

它不是聊天窗口，也不是模型运行器。它不替你批准工具权限，不把超时当成取消或完成，也不会在没连上守护进程时编造「正在执行」。

登录后，在工作台顶栏通过「界面语言」切换简体中文与 English。登录页沿用当前浏览器已保存的选择；没有保存时按浏览器语言偏好显示，没有匹配项则默认使用 English。总览、任务板、任务详情、新建表单、宿主机与令牌、流程模板、外部事件、定时任务页及工作台提示随之切换。任务内容和已记录的活动保持原文。前端尚未构建时，503 入口提示按浏览器语言偏好显示。

登录后，点击「界面语言」旁的月亮或太阳按钮，即可在深色与明亮模式间切换，不会离开当前视图。显式选择保存在当前浏览器，登录页也沿用该选择；未手动切换时，Folio 跟随系统外观，不写入偏好。

桌面端点击「Folio」旁的按钮，可将侧栏收起为图标栏或重新展开。选择保存在当前浏览器，退出后重新登录也会保留；窄屏仍使用原有底部导航。

看板的「已结单」列合并展示已完成与已关闭任务，显示合计数量，并预览最近结单的五条。每张卡片标明「已完成」或「已关闭」。点击「查看全部」可在列表里回查匹配历史，其他筛选条件保持不变。未单选状态时，列表用可移除的「已结单」筛选同时保留两类结果。状态下拉仍分别列出已完成与已关闭。

## 一键安装与启动

### macOS、Linux 和 WSL2

需要 Bash、`curl`、`tar` 和自带 npm 的 Node.js：22.x 至少 22.13、24.x（推荐）或 26 及以上。若需要补装 Paseo CLI，22.x 至少要 22.16。如果 `better-sqlite3` 没有可用的预编译版本，还需要 C++ 编译工具链与 Python 3（macOS 安装 Xcode Command Line Tools；Linux 安装 `python3`、`make`、`g++`）。

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

安装脚本在 `~/.local/share/folio`（若设置了 `XDG_DATA_HOME` 则为 `$XDG_DATA_HOME/folio`）下构建 Folio，并把 `folio` 链接到 `~/.local/bin`（`FOLIO_BIN_DIR`）。没有冲突且该目录不在 `PATH` 时，安装器会提示如何在当前终端末尾追加目录，不会修改 shell 配置。重跑同一安装器即可升级或重装，不删除用户数据。停止并重新启动运行中的站点即可切换版本。

**本机 Paseo：** Folio 安装完成后，安装器只检查、不执行本机 Paseo。检查项包括 `PATH` 上的可执行文件 `paseo`（WSL2 会跳过 Windows 的 `drvfs` 或 `9p`/`drvfs` 挂载目录，因此 WSL 里不会把 Windows 侧的 Paseo 当成已安装）、`~/.local/bin/paseo`、npm 全局 `paseo`，以及完整的 Desktop：macOS 的 `/Applications/Paseo.app` 或 `~/Applications/Paseo.app`，Linux 的 `/opt/Paseo` 或 `/usr/bin/Paseo`。已经安装的 Desktop 或 CLI，无论正在运行还是已停止，都原样保留，即使设置了 `FOLIO_INSTALL_PASEO=1`。残缺安装或非空的 Paseo 数据目录（`~/.paseo`，或已设置的 `PASEO_HOME`）不算未安装：安装器以 `paseo-detect` 非零退出，不提问、不安装，已装 Folio 仍可用。

确认未安装后，安装器在控制终端（`/dev/tty`，默认**不装**）询问是否执行 `npm install -g @getpaseo/cli`。回答 `y` 或 `yes` 才安装；空回车、`n`、`no`、其他文本或 EOF 不安装并退出 0。管道安装（`curl … | bash`）或重定向的 stdin 不算回答。没有控制终端时不挂起、不安装，除非 `FOLIO_INSTALL_PASEO=1`。该变量是唯一的非交互同意，且只在确认未安装后生效；`0`、`true`、`yes` 都不算同意。`FOLIO_SKIP_PASEO_SETUP=1` 跳过探测、提问和安装，并优先于 `FOLIO_INSTALL_PASEO=1`。Node.js 22.16+ 的下限只在即将补装时检查。探测或补装失败时非零退出，标明 `paseo-detect` 或 `paseo-install`，不回显 npm 原始输出，已装 Folio 仍可用。Ctrl+C 不安装并非零退出。安装器不会启动或改写 Paseo，不修改 shell 配置，也不添加 Folio 宿主机。npm 全局 bin 不在 `PATH` 时，按终端提示添加。

**手动连接：** 打开 Paseo Desktop 或执行 `paseo daemon start`。执行 `folio start` 并登录后，在「宿主机」添加连接并测试。

### 原生 Windows（无需 WSL）

需要 Windows 10 1809+ 或 Windows 11（x64 或 arm64）、PowerShell 5.1 或 7+，以及自带 npm 的 Node.js：22.x 至少 22.13、24.x（推荐）或 26 及以上。若需要补装 Paseo CLI，22.x 至少要 22.16。`better-sqlite3` 自带 Windows x64/arm64 预编译库；若加载失败，优先试对应架构的 Node.js 24。一键脚本不会编译 SQLite，装好工具再重跑也不会触发编译。如需手动构建，先安装 Visual Studio C++ Build Tools（使用 C++ 的桌面开发）和 Python 3，再在 Folio 源码目录依次运行 `npm ci --include=dev --ignore-scripts`、`npm exec --package=node-gyp -- node-gyp rebuild --directory node_modules/better-sqlite3 --force_build=1`、`npm run build`。使用该目录下的 `npm start` 启动；此操作不会更新一键安装版。

用普通 Windows 用户打开 PowerShell，运行：

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

发行版构建在 `%LOCALAPPDATA%\Folio`（`FOLIO_INSTALL_DIR`）；命令 `folio.cmd` 放在 `%LOCALAPPDATA%\Folio\bin`（`FOLIO_BIN_DIR`）。安装器只在当前**用户**的 PATH 末尾追加目录，不改机器 PATH 或 shell 配置。从「开始」菜单新开终端；没有同名冲突时，也可按安装提示将目录追加到当前 PowerShell 或 cmd 的 PATH。可设置 `FOLIO_SKIP_USER_PATH=1` 跳过写入。

日常数据独立保存在 `%USERPROFILE%\.folio\data`。`--data-dir` 优先于 `DESK_DATA_DIR`，再到 `FOLIO_HOME\data`。自定义数据目录请使用当前用户专用的本地 NTFS 目录；站点 CLI 会拒绝不安全的 ACL，不会修改既有权限。重复运行安装命令即可升级或重装。正在运行的站点继续使用旧版本，执行 `folio stop`、`folio start` 后切换。数据库、登录口令、连接和附件均保留。

**本机 Paseo：** 安装器检查 PATH、npm 全局目录、已知 Desktop 安装位置和卸载记录，以及本机 Paseo 数据目录（`%USERPROFILE%\.paseo` 和设置的 `PASEO_HOME`），不会执行找到的程序。已经安装的 Desktop 或 CLI，无论正在运行还是已停止，都原样保留，即使设置了 `FOLIO_INSTALL_PASEO=1`。残缺安装或数据痕迹（例如损坏的 `paseo.pid`）不算未安装：安装器以 `paseo-detect` 非零退出，不提问，已装 Folio 仍可用。确认未安装后，在真实控制台（`CONIN$` / `CONOUT$`，默认**不装**）询问是否执行 `npm install -g @getpaseo/cli`。回答 `y` 或 `yes` 才安装；空回车、`n`、`no`、其他文本或 EOF 不安装并退出 0。管道输入（`irm … | iex` 或 `echo y |`）不算回答。没有控制台时不挂起、不安装，除非 `FOLIO_INSTALL_PASEO=1`。该变量是唯一的非交互同意，且只在确认未安装后生效。`FOLIO_SKIP_PASEO_SETUP=1` 跳过探测、提问和安装，并优先于 `FOLIO_INSTALL_PASEO=1`。22.x 的 22.16、24.x 或 26+ 只在即将补装时要求。失败时非零退出，标明 `paseo-detect` 或 `paseo-install`，不回显 npm 原始输出，已装 Folio 仍可用。Ctrl+C 不安装并非零退出。安装器不会启动或改写 Paseo，也不会添加 Folio 宿主机。npm 全局目录不在 PATH 时，按终端提示添加。

**手动连接：** 打开 Paseo Desktop 或执行 `paseo daemon start`。执行 `folio start` 并登录后，在「宿主机」添加连接，填写实际的环回 WebSocket 地址（例如 Paseo 配置确实使用该端口时填 `ws://127.0.0.1:6767/ws`），再点「测试连接」。需要密码时只填在单独的密码栏。如果测试失败，请确认 Paseo 正在运行，检查端口和密码，并使用环回 TCP 监听，而非仅命名管道。安装器不会启动、连接或重新配置 Paseo，不接收密码，也不会新增或改动任何 Folio 连接。

### 启动、查看状态和停止

在任意目录运行：

```bash
folio start
folio status
folio stop
```

`folio start` 默认在后台启动日常站点，只监听 <http://127.0.0.1:47321>。全新站点不设口令，打开终端显示的地址即可进入工作台。升级会保留已有口令，即使旧 `owner-passphrase.txt` 已丢失。站点未运行时，`folio status` 返回退出码 `1`。

用 `folio passphrase set` 启用或更换口令、`folio passphrase clear` 关闭、`folio passphrase status` 查看状态。若自定义了数据目录，请传入同一个 `--data-dir`。`set` 隐藏输入并要求确认；自动化用 `--stdin` 从密钥来源传一行，不要将口令写进命令参数。设置和关闭无需重启，会使现有浏览器会话失效并删除遗留的 `owner-passphrase.txt`。新口令不以明文落盘。

总览页的首次引导只在还没有自建项目、且这个浏览器尚未完成或跳过引导时出现。它先确认已经连上一台在线的 Paseo 宿主机，再一键生成并启动初始化任务。跳过之后不再显示；手动新建项目、新建任务，以及项目区域里的初始化入口仍然可用。

`folio stop` 通过私有本机套接字或已鉴权的 Windows 命名管道通知受管实例关闭。站点仍在启动或停止请求无响应时，命令会报错，不按 PID 强杀进程。可稍后重试，或查看输出中的日志路径。

可用 `folio start --port 47322` 换端口，用 `--host` 选环回地址，或用 `--foreground`（`-f`）在前台运行并按 Ctrl+C 停止。`--port`、`--host`、`--data-dir` 分别优先于 `DESK_PORT`、`DESK_BIND`、`DESK_DATA_DIR`。设置 `FOLIO_HOME` 后，默认数据目录是 `$FOLIO_HOME/data`。若自定义数据目录，查看状态和停止时也要传同一个 `--data-dir`（或保持 `DESK_DATA_DIR` 不变）。每个数据目录只允许一个 CLI 管理的实例；另开实例需要其他目录和端口。端口被占用时，启动会报错，不会停止占用端口的服务。

### 上传和下载任务附件

使用支持流式传输的 HTTP 客户端直连已配置的 Folio 服务，不需要安装 Folio CLI 或启动本机 Folio 站点。把路由附加到配置的 HTTP(S) 服务地址；每个 ID 按独立路径段做 URL 编码，请求携带 `Authorization: Bearer <token>`。不要跟随重定向，不通过 MCP 或 JSON/base64 传文件字节。

| 操作 | Agent HTTP 路由 |
| --- | --- |
| 上传 | `POST /api/agent/v1/tasks/{taskId}/attachments` |
| 下载本任务附件 | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` |
| 用阶段令牌下载一跳关联任务附件 | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}`（本阶段任务 ID 在前） |

上传用流式 `multipart/form-data`：只发送一个名为 `file` 的非空文件字段，带文件名和 MIME 类型，multipart 边界由客户端生成。上限 25 MiB；成功返回 `201` JSON，含 `attachment.id` 和 `attachment.sha256`；空文件返回 `400 bad_file`，超限返回 `413 too_large`。例如，Node 的 `fetch` 可用 `openAsBlob` 和 `FormData` 流式上传磁盘文件。下载只接受完整的 `200`，将原始字节流写入安全目标；失败时丢弃残留的部分文件，有长度或 SHA-256 时按其校验。

- **阶段环境**（`FOLIO_TASK_ID` 或 `FOLIO_STAGE_RUN_ID` 非空）：有 `FOLIO_TOKEN` 时只配对使用 `FOLIO_BASE_URL`，缺地址即报错；没有令牌时从个人配置成对读取 `baseUrl` 和 `token`，忽略阶段地址和 `DESK_*`。
- **非阶段环境**：地址依次取 `FOLIO_BASE_URL`、已弃用的 `DESK_URL`，令牌依次取 `FOLIO_TOKEN`、已弃用的 `DESK_TOKEN`。仅有缺项时读个人配置补齐。个人配置为 `FOLIO_CONFIG_PATH` 指定文件或 `~/.config/folio/config.json`（`{"baseUrl":"https://your-folio.example","token":"…"}`）。
- 配置缺失或请求失败时，不读取本机站点凭证、浏览器 Cookie 或 `mcp_servers.json`，不猜测本机站点地址，不换身份重试。不要在命令参数和日志中放令牌；只报告 HTTP 状态及脱敏错误。

### 与另一套 `folio` 共存

目标命令目录存在非本安装管理的同名入口时，安装器拒绝覆盖。请设置 `FOLIO_BIN_DIR` 指向独立目录后重装。如果 `PATH` 中有另一套 `folio`，安装器会列出冲突路径和本安装命令的完整路径。用完整路径可明确选择本安装；可用 `which -a folio`（macOS/Linux）、`Get-Command folio -All`（PowerShell）或 `where.exe folio`（cmd）核对当前命令解析。安装器不会重排已有 PATH 条目，也不会执行另一套同名命令。

PyPI 的 `folio-cli` 同样使用 `~/.folio` 和 `FOLIO_HOME`。共存时请为两套工具分别指定数据目录：运行本站点时为 `start`、`status`、`stop` 一致传入 `--data-dir`，或在本站点的启动环境中单独设置 `DESK_DATA_DIR` / `FOLIO_HOME`。npm 的 `folio` 包名已被占用；本仓库保留 `private: true`，不发布到 npm。

## 先跑示例

示例模式不连接真实 Paseo，也不写日常库。当前版本 `0.1.0`，Paseo 适配器固定 `@getpaseo/client@0.20.3`。许可是 [MIT](LICENSE)，版权归 Folio contributors。

种子任务停在人工验收，可以点「验收完成」或「打回重做」。顶上的红条表示没有连接真实守护进程。

![示例任务停在人工验收，可以验收完成或打回重做](docs/screenshots/demo-task.png)

```bash
npm ci
npm run demo
```

浏览器打开 <http://127.0.0.1:47321>。口令是 `demo-owner`。

可从地址栏收藏或分享任一主页面或任务详情。有访问权限的人可以直开链接，登录或刷新后仍停留在目标页面。链接不包含任务板筛选条件或详情标签页。

已登录且站点启用了口令时，任务详情可以生成限时只读链接，只看这一张任务的阶段进展。地址是 `/share#<token>`：凭据在片段里，读取时只放进请求头 `X-Folio-Share-Token`，不放进 query。打开链接不用站点口令，也不建立 `folio_session`。不能改任务、看不到其他任务，也不能下载附件。评论和流程（阶段类型、是否自动推进、阶段指示原文）只有生成时勾选才返回，而且不会自动打码。完整链接只显示一次，库里只存哈希。`folio passphrase set` 轮换口令会保留未过期链接；`folio passphrase clear` 在删除口令和会话的同一事务里删掉全部链接，之后重新设口令也不会恢复。未设口令时没有这个入口。

任务详情可直接阅读说明和验收标准：宽屏时在当前操作区旁，窄屏时在操作区下方。如需修改，打开「属性 → 编辑属性」。

在任务详情的「关联」页用「被阻塞」选择前置任务，或从前置任务一侧用「阻塞」建立依赖。可指定等前置的某一阶段交付，也可等整单完成；两端都能修改解锁条件。看板和列表可「只看等前置」；打开任务即可看清还在等什么。建立依赖不会启动尚未启动的任务。

「总览 → 需要你处理」显示已等多久、哪个阶段或会话在等，并在有高打回风险或直接下游受阻时提示。默认按「优先级」排序，可切换到「等最久」或「阻塞最多」。看板和列表工具条的「需要我处理 (N)」会跳到同一个收件箱。

- 数据在 `data/demo`，和 `data/desk` 分开
- 顶栏红条：**示例数据 · 未连接真实 Paseo · 不会写入日常数据库**
- 有两个示例项目。其中一个提到 X 和抖音，只为看清看板，不是业务逻辑
- 代理目录保持空白，直到你真的连上 Paseo。空状态不是心跳

`DESK_DEMO=1` 如果指向的路径里没有 `demo` 这一级，进程会拒绝启动。

![示例总览。红条还在，项目和任务都是种子数据，在线宿主是 0](docs/screenshots/demo-overview.png)

![示例登录。口令是 demo-owner，数据在独立的 demo 目录](docs/screenshots/demo-login.png)

示例库里的名字、链接和任务都是种子数据。下面的「日常本机」才会生成只属于你这台机器的口令。

## 日常本机

```bash
npm run dev
```

监听 `127.0.0.1:47321`，数据在 `data/desk`。没有红条。这仍然不是 Paseo，只是 Folio 的日常库。

全新日常站点不生成口令或口令文件。在源码仓可用 `npx tsx cli/folio.ts passphrase set --data-dir data/desk` 管理站点口令（`clear`、`status` 同样指定目录）。Paseo 密码独立保存在 `data/desk/secrets.json`，不会回给浏览器。

不用 Vite 热更新时：

```bash
npm run build
npm start
```

没有 `DESK_CONTAINER=1` 时，`DESK_BIND=0.0.0.0` 会直接退出。

检查：

```bash
npm run check
```

顺序是类型检查、lint、测试、前端构建。

## 能跑哪些 Node

`package.json` 的 `engines.node` 是 `>=22`，这只是仓库自己声明的下限，不是「任何 22 或更新的版本都能用」。按锁文件里的 eslint 10.15.0（`^20.19.0 || ^22.13.0 || >=24`）和 vitest 5.1.1（`^22.12.0 || ^24.0.0 || >=26.0.0`）取交集，并丢掉 Node 20 之后，实际能跑的是：

- Node 22.13.0 或该分支上更高的 22（不到 23）。22.12 不够：eslint 10 把 22 这条线定在 22.13
- Node 24（推荐，当前 LTS）
- Node 26 或更新

Node 23 和 25 不在 vitest 5 的 engines 里。`package.json` 的 `private: true` 只阻止误发到 npm，不改变 MIT 许可。依赖各自的许可证随包走；制作部署镜像时仍要保留这些第三方许可证，本次源码树不另附汇编。

## 示例和真实 Paseo

| | 示例 `npm run demo` | 日常库连真实 Paseo |
| --- | --- | --- |
| 数据 | `data/demo` | `data/desk` 或 `DESK_DATA_DIR` |
| 口令 | 固定 `demo-owner` | 默认未设置，可用 `folio passphrase` 管理 |
| 页面 | 红条，代理目录为空 | 没有红条 |
| 守护进程 | 不连接，也不会伪造会话 | 连接你自己的 Paseo 守护进程 |

本机直连的文档建议端点是 `ws://127.0.0.1:6767/ws`（<https://paseo.sh/docs/sdk>，以及 `@getpaseo/client@0.20.3` 的说明）。端口和密码以那台机器为准。官方客户端的启动方式是 `npx @getpaseo/cli`。

其他设备走 Paseo relay。配对链接的解析和中继 WebSocket 地址来自 `@getpaseo/protocol@0.20.3` 的 `parseConnectionOfferFromUrl`、`parseRelayConnectionUri`、`buildRelayWebSocketUrl`。客户端把 `e2ee.daemonPublicKeyB64` 交给 `createPaseoClient`。

连上你自己的守护进程：

1. 确认它已经在听。改过端口或加了密码就用实际值。
2. 启动 Folio 并登录。用日常库，不要用示例模式。
3. 打开「宿主机」，添加一条连接。
   - 这台电脑上的守护进程：`ws://` 或 `wss://`，主机只能是 `127.0.0.1`、`localhost` 或 `::1`，路径以 `/ws` 结尾。不要把密码写进 URL。
   - 其他设备：先在那台设备上启用 relay（`paseo daemon pair`，或桌面端「配对设备」里勾选 Enable relay），把完整配对链接粘贴过来。也接受 `relay://主机:端口/会话?key=…`。Folio 用链接里的公钥做端到端加密，不会改去直连一个公网地址。
4. 「测试连接」成功只说明这次探测读到了目录，还没有开始长期观察。
5. 「开始观察」后，会话来自 `client.agents.list`，并订阅后续 `agent_update`。状态分三层：
   - 传输：`idle / connecting / connected / disconnected / disposed`
   - 快照：实时，或上次观察留下的过期快照
   - 执行：`running` 且有 `activeTurn` 才是正在执行。断线后原先的 running 变成「执行未确认」，不是心跳正常

公开的 `PaseoClient` 不返回守护进程版本。连上只表示和 `@getpaseo/client@0.20.3` 的握手通过，不表示已经核对过你安装的 Paseo 版本。

连接失败时，页面会区分地址拒绝连接、认证失败、守护进程缺少当前 SDK 的能力和握手超时。如果 SDK 报告缺少能力或要求更新宿主，页面会显示经过脱敏的 SDK 错误原文片段。

断线后 SDK 的 `reconnect.enabled` 会重连，成功后再拉一次目录。正在等待的回合如果丢了结果，记成「结果未知」，不会自动重发。进程重启时，没确认的派发同样改成未知。

可以保存多条命名连接，每台设备一条。守护进程密码和中继配对钥匙按连接放在服务器的 secrets 文件里。接口只告诉你有没有保存，不把钥匙或链接回给浏览器。改端点或更换配对钥匙会清掉这条连接的旧快照。清掉密码不会顺手删掉配对钥匙。

## 容器

镜像基于 `node:22`，这条标签必须落到 22.13 或该分支上更高的 22，不能是 22.12 或更旧。容器内监听 `0.0.0.0`，但不把端口发布到宿主。不要在 compose 里加 `ports:`。Cloudflare Tunnel 或其他反代和容器走同一个外部 Docker 网络 `tunnel` 时，源站用 `http://folio:47321`。浏览器的 Host 必须写进 `DESK_ALLOWED_HOSTS`。没写进名单的主机名仍然 403。不要写 `*`。

`DESK_ALLOWED_HOSTS` 和 `FOLIO_AGENT_BASE_URL` 没有默认值，compose 缺了它们会失败。把值放在不提交的 `.env` 或当前 shell 里。示例主机名是 `folio.example.com`，换成你自己的隧道域名。

```bash
docker network create tunnel
cp .env.example .env
# 至少写成：
# DESK_ALLOWED_HOSTS=folio.example.com
# FOLIO_AGENT_BASE_URL=https://folio.example.com
docker compose up --build
# 可选：用隐藏输入启用口令。
docker compose exec folio npx tsx cli/folio.ts passphrase set
docker compose exec folio npx tsx cli/folio.ts passphrase status
# 如需显式关闭：
docker compose exec folio npx tsx cli/folio.ts passphrase clear
```

已经在用这份 compose 的部署：服务名 `folio`、卷 `folio`、外部网络 `tunnel`、容器内 `DESK_CONTAINER=1`、`DESK_BIND=0.0.0.0`、`DESK_PORT=47321`、`DESK_DATA_DIR=/data` 都不变，仍然不映射宿主端口。以前写死在 compose 里的隧道主机名，现在要自己放进 `.env` 的 `DESK_ALLOWED_HOSTS` 和 `FOLIO_AGENT_BASE_URL`（`https://` 加同一个主机名）。数据卷里的库和口令不用搬。不要趁迁移把 Host 改成 `*`，也不要补上宿主端口。

数据卷是 `/data`（SQLite、`secrets.json`）。口令命令从 `DESK_DATA_DIR` 读取 `/data`；自动化用 `docker compose exec -T folio npx tsx cli/folio.ts passphrase set --stdin`，从密钥来源传入一行。Paseo 守护进程不在这个镜像里。容器里的 `127.0.0.1` 不是宿主机的守护进程。宿主上的 daemon 要么开 relay，把配对链接粘到「宿主机」页，要么和 Folio 处在同一个网络命名空间里才能用环回地址。

`FOLIO_AGENT_BASE_URL` 只注入给 Paseo Agent，当作回调根。界面上的 Webhook 地址仍是浏览器当前源。

## 流程任务

打回阈值、Paseo 归档、Agent 复用、worktree 和定时等待详见[流程模板规则](docs/workflow-templates.zh-CN.md)。

在任务详情启动流程。启动时才固化所选模板的快照，即使任务接下来要等待上游或并发空位。启动前可指定模板，也可跟随当时所属项目的默认模板。纯人工阶段等人通过，定时阶段到期后继续。Agent 回合以 `idle` 结束且尚未交付时，流程会等待交付。可以继续对话，或由人通过或打回这个阶段。

Agent 明确报告执行报错时，若未触发模型切换，阶段进入待交付；会话可续时，直接在 Paseo 继续同一运行。产出需返工或无会话可续时，可写明原因打回当前或更早阶段。启动中或运行中的代理与 Folio 断联时，Folio 保留原运行、令牌和并发槽，原端点恢复连接后自动查证；断联期间不能通过、验收或打回，创建请求在途时也不能打回。在线对账仍无法确认是否已创建时，先在 Paseo 确认远端未启动，再打回重做。连接换址不会迁移或取代原运行；迟到的创建回执或新端点查无记录，均不会吊销原运行令牌或释放它所占的槽位。

末段 Agent 交付时，`autoAdvance: true` 会自动结单，`autoAdvance: false` 会等人验收。末段纯人工阶段等人通过，末段定时阶段到期后自动结单。

人工验收推进到可自动结单的末段 Agent 时，详情会显示接手阶段；Agent 交付后不用再验收。若 Agent 停下未交付，或宿主机未注入 Folio MCP，可在任务详情的 **流程干预** 中，按当前可用操作选择人工交付并结单，或填写原因打回重做。

在流程模板设置「打回提示阈值」（1–20，默认 3）。发出 Agent 启动请求时，若整张任务的打回次数已达提示阈值，就会附上返工引导，即使宿主机关闭 Folio MCP 注入。「超限引导提示词（可选）」留空时使用内置英文引导。硬上限为提示阈值的两倍：达到硬上限的那次自动打回仍放行，再次收到可执行的自动打回请求才挂起等人。模板设置和 Agent 阶段可选的更早默认打回目标均在启动流程时固化。人工「打回重做」仍可选当前或更早的阶段，也计入总次数，但不受拦截。只有结单或主动「重置打回次数」才清零；重置不会恢复挂起的运行。

在网页里保存已有模板后，若有仍绑定且未结束的任务会收到补丁或暂时不能迁移，会再提示一次并可以一键迁移。已交付阶段保持为历史。当前阶段和后续阶段合成一份补丁，运行中也不打断会话；单项冲突只跳过并说明，没有剩余补丁则跳过该任务。没有变化则视为已是最新（含只改模板名、说明或模型目录宿主机）。MCP `update_template` 保存后默认做这次迁移，传 `migrateTasks: false` 则只改模板。非布尔值会拒绝且不写库。人类接口和 Admin REST 保存模板不会迁移任务。模板创建与更新接口（人类 REST、Admin REST 以及 MCP `create_template` / `update_template`）同时返回只读、非阻断的 `promptCheck` 检查结果，用于提醒同模板内重复、跨模板复用和超过 3,000 字的阶段指令，不会改写提示词或阻断保存。不要再传已删除的 `scope`。详见[流程模板规则](docs/workflow-templates.zh-CN.md)。

同一模板更新后，可在单张任务的「流程运行」里选择「迁移模板版本」，预览补丁、阶段变化和下一待执行阶段后再确认。确认不启动新运行；已交付的阶段不会重跑，原交付和运行仍可在历史中查看。已完成、已关闭或尚未绑定的任务不能迁移。开放运行不阻止安全字段更新，也不会给该会话发消息。新版阶段需要复用旧 worktree 时不能更换宿主；显式指定的目录必须与 worktree 的创建目录一致，而不是与 Agent 的执行目录一致。如果旧记录无法证实创建目录，则不允许按显式目录迁移。仅修改或清空项目默认目录不影响复用原 worktree。取消单任务预览不会改变该任务。

「评论」标签页中的评论以及「属性 → 活动记录」折叠面板中的流程正文以 Markdown 显示，支持管道表格；宽表格在正文内横向滚动。已发表的评论为追加式不可变记录，不支持修改正文或硬删除；需要更正或跟进时，请通过语义状态核销或追加新评论。原始 HTML 只显示为文字，图片不加载，只有 `http`、`https`、`mailto` 绝对链接可以点击。

评论以左对齐时间线卡片展示，最新消息在底部。Ctrl/Cmd+Enter 发送，Enter 换行。输入 `@` 可选一个或多个运行过的 Agent 阶段，也可全选。选中的阶段在光标处插入内联高亮标签，发表后仍显示高亮；整块删除标签可取消该阶段。手打或粘贴普通 `@` 文字不会发通知。Folio 先保存评论，再向各阶段最新绑定的 Agent 各尝试发送一次，同一会话只发送一次，不打断回合。评论下方逐阶段展示回执，不声称 Agent 已读。Folio 不补发、不恢复已归档会话，评论唤起的回合也不会让待交付流程恢复运行。

发送成功后自动滚动定位到新评论和回执。发送失败时保留草稿。

流程模板可独立开启「阶段交付后自动归档 Agent」和「流程完成后自动归档 Workspace」。两项默认关闭，已绑定流程的任务保留快照中的设置。归档 Workspace 会一并收起其中的 Agent 和终端，受管 worktree 目录由 Paseo 移除。Folio 在归档前核对归属，并按 Paseo 公开 Agent 目录核对共用情况；发现共用、无法确认归属或无法完成核对时跳过（例如目录超过单次返回的 200 条上限）。

「优先复用同阶段 Agent」是独立的模板开关，默认关闭。任务启动流程时固化该设置，只随主动模板迁移更新。任务重入同一 Agent 阶段时，Folio 向 Paseo 核实最近一次绑定的 Agent；兼容且可续用时沿用原会话。已归档或有待批权限的 Agent 不发续跑消息；确认原 Agent 不可用时新建，断联或投递结果未知时等待查证，不重复派发。

核对后、归档请求发出前新启动的 Agent 仍可能被一并归档。Paseo 公开目录中看不到的 Agent（例如其 provider 不可用或被隐藏，或 Paseo 内部 Agent）无法核对，会随 Workspace 一并归档。移除的 worktree 中未提交的改动可能丢失。若打回已完成的任务需要复用已归档的 Workspace，请先在 Paseo 恢复该 Workspace，再打回。

归档失败或结果未确认时，Folio 不会重试，可在 Paseo 手动归档。两项都开启且末段为 Agent 阶段时，只有 Paseo 确认末段 Agent 已归档，Folio 才会继续处理 Workspace 归档。

Paseo 释放闲置的 Agent 进程但保留会话时，阶段会等待交付。在 Paseo 继续同一个 Agent，就能交付原阶段运行。阶段启动或执行途中与宿主机失联时，Folio 会保留运行，重连后自动查证。在线执行报错会保留诊断，等待人工处理；只有确认原会话不可用后，才会按实际原因显示失败和打回建议。

没有流程的旧版关联派发：

1. 把任务关联到某个实时会话。关联不会发提示。
2. 再点「派发」。默认 `activeTurnBehavior: "steer"`。对方如果正在跑，或有未处理的权限请求，这次不会发送。只有勾上「明确打断」才会带 `interrupt`，而且有权限请求时仍然不发、也不代批。
3. 同一轮详情共用一个幂等键，重复点击不会再送一条。守护进程侧同时带上 `messageId`。
4. 任务尚未绑定流程时，Folio 根据 `waitForFinish` 的结果更新任务：
   - `idle`：任务改为待验收
   - `permission`：任务受阻，提示你去 Paseo 里处理
   - `error`：任务受阻
   - `timeout`：任务保持进行中。等待超时不会取消代理，也不会标完成

   若流程已启动，迟到结果只记入派发历史，不改变任务状态。
5. 人在详情里点「验收通过」后，状态才是已完成。退回会回到进行中。已完成后编辑标题等属性不会重开任务；需要重开时，在「属性」中明确改选状态并保存。

决定不做时，在任务详情点「关闭任务」并填写原因。「已关闭」不是「已完成」：流程不再推进，未满足的下游依赖不会自动解锁。原评论、附件和外链产物仍可查看，不再允许新增或删改附件与外链产物；评论流只读，不再接收新评论。Folio 会吊销阶段令牌，但不会停止或归档外部 Paseo Agent。以后要做时，请新建并关联任务。

## 代理怎么回报

在「宿主机 → 令牌」填写名称即可签发客户端令牌（`desk_`）。客户端操作以令牌名署名。明文只显示一次；丢失令牌或不再信任该客户端时，可单独吊销。

**仅签发给完全信任的客户端。** 每枚客户端令牌通过 `/api/agent/v1/*` 与 `POST /api/agent/v1/mcp` 获得全局管理权限，也可代过 `human_only` 纯人工阶段。令牌仍不能读取密钥、修改负责人鉴权，或验收、完成无流程任务。升级后原有客户端令牌无需重签即获得相同权限，已吊销的令牌不会恢复。

仅 `admin` 可调用 `POST /api/agent/v1/tasks/:id/close` 或 MCP `close_task`。必须传 `reason`；有流程的任务还必须传 `expectedRunId`（没有当前运行时显式传 `null`）。

```bash
export FOLIO_BASE_URL=http://127.0.0.1:47321
export FOLIO_TOKEN=desk_...   # 不要写进仓库

npm run desk -- tasks list
npm run desk -- tasks progress --id tsk_... --note "补了测试" --next "等人看"
npm run desk -- tasks artifact --id tsk_... --label "diff" --href "https://example.invalid/diff"
npm run desk -- tasks submit --id tsk_... --note "请验收"
```

`npm run desk` 已弃用，运行时向 stderr 输出警告，并将在至少一个版本周期后移除；请改用 HTTP MCP `POST /api/agent/v1/mcp` 或 `/api/agent/v1/*` REST 接口。

标准输入上的 JSON-RPC 适配器公布 Folio 返回的工具表。阶段令牌（`folio_run_`）只公布该阶段能调用的工具，`add_artifact` 不要求 `taskId`。工具发现失败时，只有外部客户端令牌会退回原来的四个 REST 工具，并在 stderr 输出一次性弃用警告。

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

需要无守护进程的单次 HTTP MCP 调用（包括关闭 Folio MCP 注入的宿主机）时，可使用 `folio tool`：

```bash
folio tool list [--json]
folio tool info <toolName>
folio tool call <toolName> [<jsonArgs>]
printf '{"taskId":"tsk_...","body":"..."}' | folio tool call add_comment
```

`folio tool` 与 `folio attachment` 复用同一套凭据优先级（`FOLIO_BASE_URL` / `FOLIO_TOKEN`，或 `~/.config/folio/config.json` / `FOLIO_CONFIG_PATH`；当进程已有 `FOLIO_TASK_ID` 或 `FOLIO_STAGE_RUN_ID` 且未注入 `FOLIO_TOKEN` 时，成对读取配置文件里的 `baseUrl` 与 `token`），拒绝跟随重定向并脱敏已知令牌。每次 `folio tool call` 现场读取 `FOLIO_TASK_ID` 与 `FOLIO_STAGE_RUN_ID`，按非空值附带 `x-folio-task-id` 与 `x-folio-stage-run-id` 请求头，且不篡改 `args.taskId`。管理令牌调用 `add_comment` / `POST /api/agent/v1/tasks/:id/comments` 或 `add_evidence` / `POST /api/agent/v1/tasks/:id/evidences` 时：

- 同任务同阶段调用会自动记录所属 `stageRunId`（并对已确认同会话复用做归一化），`scope: "stage"` 评论默认绑定该阶段。
- 跨任务调用（上下文任务与目标 `taskId` 不同）或同任务跨阶段评论（`scope: "stage"` 指向其他阶段）若未显式传入 `stageRunId` 会直接返回 `400 bad_field`（传 `null` 表示不归属阶段，或传目标任务合法 `stageRunId`；`scope: "stage"` 且 `stageRunId: null` 时须同时显式传 `scopeStageId`）。
- 未携带阶段上下文头或 `sourceTaskId` / `sourceStageRunId` 的外部调用保持不归属（`stageRunId: null`）；阶段令牌（`folio_run_`）始终忽略上下文头，显式传不匹配的 `stageRunId`、`sourceStageRunId` 或 `sourceTaskId` 一律返回 `403 forbidden`。

### 已弃用的遗留兼容入口

以下兼容入口已弃用，会输出非破坏性警告（CLI/MCP 写 stderr，路由返回 HTTP 弃用响应头），并将在至少一个版本周期后由独立任务移除：

- `npm run desk`：改用 HTTP MCP `POST /api/agent/v1/mcp` 或 `/api/agent/v1/*` REST。
- stdio MCP 的 legacy 发现回退与旧工具 `list_my_tasks`、`post_progress`、`add_artifact`（仅 REST 回退时告警）、`submit_for_review`：改用 HTTP MCP `POST /api/agent/v1/mcp` 的 `list_tasks`、`add_comment`、`add_artifact` 及工作流 `deliver_stage`。
- Agent CLI 旧环境变量别名 `DESK_URL` / `DESK_TOKEN`：改用 `FOLIO_BASE_URL` / `FOLIO_TOKEN`（附件 CLI 也可用 `~/.config/folio/config.json`）。
- `POST /api/agent/v1/tasks/:id/progress` 与 `POST /api/agent/v1/tasks/:id/submit`：改用 `POST /api/agent/v1/tasks/:id/comments` 与 `PATCH /api/agent/v1/tasks/:id`，工作流阶段用 `POST /api/agent/v1/tasks/:id/deliver`。两者响应均带 `Deprecation: true` 与 `Warning` 头。

`POST /api/agent/v1/tasks/:id/artifacts` 以及服务端主运行变量 `DESK_BIND`、`DESK_PORT`、`DESK_DEV`、`DESK_DEMO`、`DESK_DATA_DIR`、`DESK_CONTAINER`、`DESK_ALLOWED_HOSTS` 不在弃用范围。

宿主机开启 Folio MCP 注入时，Folio 会为阶段 Agent 配置 HTTP MCP 和一次性的 `folio_run_` 令牌。外部客户端不会默认接入；如需管理，请为客户端配置 `desk_` 管理员令牌，调用同一个 `POST /api/agent/v1/mcp` 端点。

宿主机关闭 Folio MCP 注入时，Folio 只为阶段 Agent 传递 `FOLIO_TASK_ID` 与 `FOLIO_STAGE_RUN_ID`，不再传递 `FOLIO_BASE_URL`、`FOLIO_TOKEN`、`mcpServers` 或 `toolPolicy`。新建与同会话复用续跑提示词统一使用精简首读口径，不再附带未注入说明、预配入口引导或长段凭据禁令；`get_task_context`（`mode: "stage"`）不再返回 `rules.authGuidance`，并保持 `rules.deliveryGuidance`、`rules.rejectGuidance`、`readMore.attachments` 与评论通知动作行简洁。同时，每个宿主机在「宿主机」详情页支持可选配置**系统提示词**（首尾去空白后最多 20,000 字，纯空白视同清空）：无论是否开启 Folio MCP 注入，非空时都会在新建阶段 Agent 时透传至 Paseo 原生 `config.systemPrompt`，留空时不传；修改或清空仅影响后续新建会话，不会重启或修改已在运行或同会话续跑的会话。

新建阶段 Agent 从启动消息拿到任务 ID、标题、首读提示与阶段指令；其首读使用 `get_task_context` 的 `mode: "stage"`（或 `GET /api/agent/v1/tasks/:id/context?mode=stage`），返回当前运行规则、交付指引、打回或换模型交接及摘要计数，不带历史预览。阶段指令已随启动或变更续跑消息投递且未变更时，`mode: "stage"` 默认省略 `currentStage.promptTemplate` 并标出 `promptTemplateInPrompt: true` 与 `promptTemplateLength`；外部接管会话、非代理阶段、无确认记录的旧运行、运行中提示词已迁移变更，或显式传 `includeOmitted=true` / `mode: "full"` 时仍返回原文。同会话复用续跑时，若阶段指令未变更且已确认则不重发；若任务说明与验收标准指纹未变化，`mode: "stage"` 同样省略重复长正文（标出 `descriptionInSession` / `acceptanceCriteriaInSession` 与长度元数据），一旦正文被编辑、新建/跨模型重建了新会话或显式回读即自动返回最新全文。仅在任务或其关联任务存在附件时才输出 `readMore.attachments`。MCP 中阶段令牌可省略 `taskId`，只能指定自己的 `runId`；即使宿主机未注入 Folio MCP，预配的 admin 令牌也能按任务 ID 首读并交付。

省略 `mode` 返回不超过 48 KiB 的默认视图，包含省略数量和 `readMore` 续读指引。用 `mode: "full"` 读取原有未收缩视图，其中评论和运行仍各预览最近 20 条；原文可用 `get_task_comments` 和 `get_stage_runs` 按 ID 或分页读取。`get_linked_task` 默认同样有界，也支持用 `mode: "full"` 在既有权限内读取未收缩的一跳视图。

阶段的 `promptTemplateTruncated: true` 表示模板仅返回预览，或在预算紧张时完全省略 `promptTemplate`。`promptTemplateLength` 是原文的 UTF-16 单元数；按 `readMore.full` 可读回原文。

交付前，Agent 可用 `add_evidence` 或 `POST /api/agent/v1/tasks/:id/evidences` 记录实际核验结果。必填 `kind`（`diff`、`check`、`review` 或 `note`）及 `title`；可附结果、摘要、命令、变更文件、本任务的产物或附件引用，也可用稳定键或从 1 开始的序号关联验收项。阶段令牌的证据绑定自身开放运行。精简首读只返回计数，证据正文可通过 `GET /api/agent/v1/tasks/:id/evidences` 或完整上下文读取。

证据保留提交时的验收项键、序号、结论和备注。`criteriaRefs[].currentItemKey` 指向可确认的当前条目；历史证据或无法确认的关联为 `null`，仍可查阅原记录，但不计入当前覆盖。

任务详情中的验收清单只允许已登录的人勾选，勾选不会改写验收标准原文。打回会清空勾选，并将此前证据归入历史轮次。如果核对时任务被打回或验收标准被编辑，请刷新并确认当前清单再勾选。编辑会保留能确认归属的勾选；无法辨别原行的重复条目需重新核对。缺证据、有失败项或未全部核对时仅提醒，不阻止通过或打回。

## 外部事件

在「外部事件」页建事件源。页面上的 Webhook 地址取浏览器当前源（`window.location.origin`），不是 `FOLIO_AGENT_BASE_URL`。密钥只显示一次：

```text
POST https://folio.example.com/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<hmac-sha256 of raw body>
```

也认 `X-Hub-Signature-256` 和 `Authorization: Bearer <secret>`。签名不过返回 401。人登录后也可以 `POST /api/events/ingest` 直接投标准化事件，用来试路由。同一外部键会归并到已有任务。规则可以指定项目、模板和是否自动启动流程。

在「外部事件」页头切换到「出站通知」（`/events?tab=outbound`），可配置带 `X-Folio-Signature-256` 签名的标准 JSON（`schemaVersion: 1`）出站任务事件通知，通过轻量中继对接飞书、企微、Telegram 机器人或外部工单系统回写。完整目标地址与签名密钥均保存在 `secrets.json`（`0600`），保存或轮换后不再明文回显；默认仅允许公开 HTTPS 并拦截内网、云元数据、重定向与自环，对接本机或内网中继需由运维显式配置 `FOLIO_WEBHOOK_ALLOWED_ORIGINS`。出站通知仅限已登录人类工作台管理（公网暴露前请启用站点口令），示例模式禁止任何真实外呼。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `DESK_BIND` / `DESK_PORT` | 监听地址和端口。非容器拒绝 `0.0.0.0`。默认 `127.0.0.1:47321` |
| `DESK_CONTAINER` | `1` 才允许容器内绑定 `0.0.0.0`。仍然不要把这个端口映射到宿主 |
| `DESK_ALLOWED_HOSTS` | 额外放行的 Host。不要写 `*`。compose 里必填 |
| `DESK_DATA_DIR` | SQLite、口令、密钥和本地附件 |
| `DESK_DEMO` | `1` 时用示例库，目录路径必须包含 `demo` |
| `FOLIO_AGENT_BASE_URL` | 注入给 Paseo Agent 的回调根，例如 `https://folio.example.com`。界面上的 Webhook 仍是浏览器当前源。compose 里必填 |
| `FOLIO_PASEO_WEB_URL` | 任务详情打开当前 Paseo workspace 的 Web 根。默认 `https://app.paseo.sh`。只接受不带账号、query、hash 的 http/https，末尾 `/` 会去掉 |
| `FOLIO_ATTACHMENT_STORAGE` | `local`（默认）或 `s3`。Compose 里是 `${FOLIO_ATTACHMENT_STORAGE:-local}`，要在 `.env` 或 shell 里改，才会进容器 |
| `FOLIO_S3_BUCKET` / `FOLIO_S3_REGION` | S3 必填 |
| `FOLIO_S3_ENDPOINT` / `FOLIO_S3_FORCE_PATH_STYLE` / `FOLIO_S3_PREFIX` | 可选，兼容自建 S3 |
| `FOLIO_S3_ACCESS_KEY_ID` / `FOLIO_S3_SECRET_ACCESS_KEY` | 成对出现，或一起省略走环境凭证。不要写进仓库 |
| `FOLIO_METRICS_PORT` | 可选的独立 Prometheus 指标监听端口，默认关闭。必须是有效端口且不能与 `DESK_PORT` 相同；未设置时不监听额外端口，主端口也不暴露 `/metrics` |
| `FOLIO_METRICS_BIND` | 指标监听地址，默认 `127.0.0.1`。非容器只允许环回；容器模式可绑定容器内网，但不要把该端口发布到宿主机 |
| `FOLIO_WEBHOOK_ALLOWED_ORIGINS` | 可选的逗号分隔精确 `scheme://host[:port]` 来源白名单，用于放行本机或内网出站通知中继（禁止 `*`、凭据、路径、参数或锚点）；云元数据、重定向与自环仍无条件拦截 |

## 信任边界

Folio 是单人工具，默认只监听环回。未设站点口令时，能连到工作台的人可能无需认证即可读取和操作数据。非环回免密只告警，不阻断已允许的访问。如果站点正在非环回监听，即使当前终端的绑定配置不同，`folio passphrase clear` 也会告警。反向代理或隧道也能把仅监听环回的站点对外开放；**没看到告警不代表站点没有对外暴露**。对外开放前，请启用站点口令或可靠的外层认证。

- 限时只读链接只在启用站点口令后可用（示例站点也算）。它不是第二套登录，也不放宽环回监听或 `DESK_ALLOWED_HOSTS`。凭据不要写进 query；若反代记录路径，片段形式不会进入路径日志。
- 遗留的 `owner-passphrase.txt` 仍是机密。只有示例模式还会生成这个文件。
- 拿到客户端令牌的人可管理 Folio 全局，并代过纯人工阶段
- 浏览器只留 HttpOnly 会话 cookie。CSRF 令牌在登录后由内存持有。Paseo 密码和代理令牌不进 `localStorage`
- 变更请求要带 `x-desk-csrf`，并且 `Origin` 必须和页面同一个主机
- 应用默认拒绝监听非环回地址。容器模式只额外允许容器内的 `0.0.0.0`。请求的 Host 默认仍必须是环回；`DESK_ALLOWED_HOSTS` 可以点名放行隧道域名。守护进程端点也不能指到公网
- 日志会抹掉 `password=` 这一类片段。接口响应不返回密码

人的验收接口和代理接口是分开的。代理路由只认 `Authorization: Bearer`。

人类任务详情 `GET /api/tasks/:id` 的 `acceptanceAction` 提供当前可用的结单动作。`accept_task` 对应 `POST /api/tasks/:id/accept`，`approve_final_stage` 对应 `POST /api/tasks/:id/stages/:stageId/approve`。流程任务提交时带上动作里的 `expectedRunId`，服务端在执行时重验。字段为 `null` 时没有可用的结单动作。

漏洞不要开公开 issue。私人报告入口可用之前，没有另设联系方式，见 [SECURITY.md](SECURITY.md)。

## 数据

SQLite 文件是 `data/desk/desk.sqlite`（示例模式是 `data/demo/desk.sqlite`）。项目、任务、产物、活动、连接、观察快照、令牌哈希和会话都在里面。观察快照在连接断开后仍会留下，但界面会标成过期，不会把它显示成实时心跳。

`data/` 已在 `.gitignore` 里。

## 测试覆盖了什么

这些测试使用假的 Paseo 会话。它们证明适配器边界和状态机，不证明你机器上的守护进程此刻可用。

- 任务写进 SQLite 后重新打开还在；日常库不会被示例数据写入
- 代理提交后是待验收；代理调用验收或 `done` 会被拒绝；请求体里的状态和角色不会被采信
- 人把状态直接改成完成也会被拒绝，只能走验收
- 没登录、没有 CSRF、非环回 Host 会被挡住
- 连接响应里没有密码
- `idle / permission / error / timeout` 的映射
- 忙和权限未决时不发送；重复幂等键不二次发送；连接丢失记为未知且不重发
- 断开后 running 变成未确认，重连后重新拉目录
- 官方客户端配置打开了重连，发送时带 `messageId` 和 `steer`
- 适配器源码不调用权限批准，也不引用 SDK 的 internal 路径（只有 `server/paseo/official.ts`，因为公开 client 没有 `applyAgentConfig` 和 `switchAgentProvider`）
- MCP 工具列表里没有完成或验收

## 已知缺口

- 回合输出只保存 `waitForFinish` 的 `lastMessage`，不是完整时间线
- 刷新时看到空闲、发送前对方刚好开跑，这次仍可能以 `steer` 送出。忙的判断发生在发送前的 `refresh`
- 目录超过约一千条会话时会截断，并应在 Paseo 里归档不再使用的会话
- Folio 不提供组织或计费功能，也不自行调用模型

参与改动见 [CONTRIBUTING.md](CONTRIBUTING.md)。
