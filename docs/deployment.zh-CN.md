# 部署、配置与安全

[English](deployment.md) · [返回中文 README](../README.zh-CN.md) · [安装与 Paseo](setup.zh-CN.md)

本手册汇总 Docker Compose 自托管部署、旧版迁移、完整环境变量参考、信任边界、限时只读分享链接、SQLite 存储与已知产品边界。

## Docker Compose 部署

镜像基于 `node:24-bookworm-slim`。容器内监听 `0.0.0.0`，不将端口发布到宿主机，请勿在 `docker-compose.yml` 中添加 `ports:`。Cloudflare Tunnel 或其他反代与容器共享外部 Docker 网络 `tunnel` 时，源站为 `http://folio:47321`。

浏览器请求的 `Host` 必须列入 `DESK_ALLOWED_HOSTS`（未列入的主机名仍返回 `403`，禁止写 `*`）。`DESK_ALLOWED_HOSTS` 与 `FOLIO_AGENT_BASE_URL` 均无默认值，缺失时 Compose 会直接失败。请将它们写入不提交的 `.env` 或当前 shell，并将 `folio.example.com` 替换为你的域名：

```bash
docker network create tunnel
cp .env.example .env
# 至少配置：
# DESK_ALLOWED_HOSTS=folio.example.com
# FOLIO_AGENT_BASE_URL=https://folio.example.com
docker compose up --build

# 可选：隐藏输入启用口令。
docker compose exec folio npx tsx cli/folio.ts passphrase set
docker compose exec folio npx tsx cli/folio.ts passphrase status
# 自动化：从密钥源传入一行，不回显。
# docker compose exec -T folio npx tsx cli/folio.ts passphrase set --stdin
# 显式关闭口令：
docker compose exec folio npx tsx cli/folio.ts passphrase clear
```

- **数据卷：** `/data` 保存 SQLite 与 `secrets.json`。口令命令从 `DESK_DATA_DIR` 读取 `/data`。
- **Paseo 访问：** 镜像不包含 Paseo 守护进程；容器内的 `127.0.0.1` 不是宿主机守护进程。宿主机 daemon 需开启 relay 并把配对链接粘贴到「宿主机」页，或与 Folio 共享网络命名空间后使用环回地址。
- **回调根：** `FOLIO_AGENT_BASE_URL` 仅注入给 Paseo Agent 作为回调根；界面上显示的 Webhook 地址仍为浏览器当前源（`window.location.origin`）。

### 预构建 Nightly 容器镜像

官方 GitHub Container Registry 每晚自动基于 `main` 分支构建并发布支持双架构（`linux/amd64` 与 `linux/arm64`）的每日测试镜像：

- **每日浮动标签：** `ghcr.io/achanyao/folio:nightly`
- **提交回滚标签：** `ghcr.io/achanyao/folio:nightly-<short-sha>`（7 位提交短 SHA）

`:nightly` 跟踪主分支最新提交，属于开发预览构建，不等同于正式 SemVer 版本或 `latest` 标签。仓库内置的 `docker-compose.yml` 默认仍走 `folio:local` 本地源码构建（`docker compose up --build`）。

如需跳过本地原生依赖编译、直接使用预构建镜像，可拉取后在自己的部署覆盖文件中仅覆盖 `image:`（继续保留 `DESK_ALLOWED_HOSTS` 禁 `*`、`FOLIO_AGENT_BASE_URL`、外部 `tunnel` 网络、`/data` 数据卷以及禁止发布宿主 `ports:` 的全部安全要求）：

```bash
docker pull ghcr.io/achanyao/folio:nightly
```

```yaml
# 示例：在 docker-compose.yml 同级放置不提交的 compose.override.yaml
services:
  folio:
    image: ghcr.io/achanyao/folio:nightly
    pull_policy: always
```

如需固定版本或按需回滚，可将 `:nightly` 替换为 `:nightly-<short-sha>`。使用覆盖文件时，建议执行 `docker compose up -d --no-build`，避免触发本地重编译。

## 旧版 Compose 部署迁移

已在使用本 Compose 文件的部署保留服务名 `folio`、卷 `folio`、外部网络 `tunnel` 以及容器内变量 `DESK_CONTAINER=1`、`DESK_BIND=0.0.0.0`、`DESK_PORT=47321`、`DESK_DATA_DIR=/data`，宿主端口保持不发布。

将原本写死在 `docker-compose.yml` 中的隧道域名迁至 `.env` 的 `DESK_ALLOWED_HOSTS` 与 `FOLIO_AGENT_BASE_URL`（`https://` 加同一域名）。数据卷里的数据库和口令无需搬迁。切勿趁迁移把 `DESK_ALLOWED_HOSTS` 改为 `*` 或发布宿主端口。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `DESK_BIND` / `DESK_PORT` | 监听地址与端口。非容器环境拒绝 `0.0.0.0`。默认 `127.0.0.1:47321` |
| `DESK_CONTAINER` | 设为 `1` 才允许在容器内绑定 `0.0.0.0`，仍不要将该端口映射到宿主机 |
| `DESK_ALLOWED_HOSTS` | 额外放行的 `Host` 域名。禁止写 `*`。Compose 必填 |
| `DESK_DATA_DIR` | SQLite、口令、密钥与本地附件目录 |
| `DESK_DEMO` | 设为 `1` 时启用示例库，目录路径必须包含 `demo` |
| `FOLIO_AGENT_BASE_URL` | 注入给 Paseo Agent 的回调根（如 `https://folio.example.com`）。界面 Webhook 仍用浏览器当前源。Compose 必填 |
| `FOLIO_PASEO_WEB_URL` | 任务详情打开当前 Paseo workspace 的 Web 根。默认 `https://app.paseo.sh`，仅接受无账号/query/hash 的 http/https，末尾 `/` 自动去掉 |
| `FOLIO_ATTACHMENT_STORAGE` | `local`（默认）或 `s3`。Compose 使用 `${FOLIO_ATTACHMENT_STORAGE:-local}`，须在 `.env` 或 shell 中修改才会进入容器 |
| `FOLIO_S3_BUCKET` / `FOLIO_S3_REGION` | S3 存储必填 |
| `FOLIO_S3_ENDPOINT` / `FOLIO_S3_FORCE_PATH_STYLE` / `FOLIO_S3_PREFIX` | 可选，兼容自建 S3 服务 |
| `FOLIO_S3_ACCESS_KEY_ID` / `FOLIO_S3_SECRET_ACCESS_KEY` | 成对设置，或一起省略以走环境凭证。切勿提交至仓库 |
| `FOLIO_METRICS_PORT` | 可选的独立 Prometheus 指标端口（默认关闭）。须为有效端口且不同于 `DESK_PORT`；未设时不监听且主端口不暴露 `/metrics` |
| `FOLIO_METRICS_BIND` | 指标监听地址（默认 `127.0.0.1`）。非容器仅允许环回；容器内可绑内网，但不要发布到宿主机 |
| `FOLIO_WEBHOOK_ALLOWED_ORIGINS` | 可选的逗号分隔精确 `scheme://host[:port]` 来源白名单，放行本机或内网出站通知中继（禁止 `*`、凭据、路径、参数或锚点）；云元数据、重定向与自环无条件拦截 |

安装器、CLI 及代理凭据变量（`FOLIO_HOME`、`FOLIO_VERSION`、`FOLIO_REF`、`FOLIO_ARCHIVE_URL`、`FOLIO_BIN_DIR`、`FOLIO_INSTALL_DIR`、`FOLIO_SKIP_USER_PATH`、`FOLIO_INSTALL_PASEO`、`FOLIO_SKIP_PASEO_SETUP`、`FOLIO_CONFIG_PATH`、`FOLIO_BASE_URL`、`FOLIO_TOKEN`、`PASEO_HOME`）详见[安装与 Paseo](setup.zh-CN.md) 与[接口与 MCP 参考](api-reference.zh-CN.md#流式任务附件-http-数据面)。

## 信任边界与安全

Folio 是单人工具，默认只监听环回。未设站点口令时，能连到工作台的人可能无需认证即可读写数据。非环回免密监听时 Folio 会告警（`folio passphrase clear` 在当前终端绑定配置不同时也会告警），但不阻断已允许的访问。反向代理或隧道同样可能对外暴露环回站点：**没看到告警不代表站点私有**。对外开放前，请启用站点口令或可靠的外层认证。

- 遗留的 `owner-passphrase.txt` 仍视为机密；目前仅示例模式会生成该文件。
- 持有客户端令牌（`desk_`）者可管理 Folio 全局并代过 `human_only` 纯人工阶段，仅应签发给完全信任的客户端。
- 浏览器只存 HttpOnly `folio_session` Cookie；CSRF 令牌登录后保存在内存中。Paseo 密码与代理令牌不写入 `localStorage`。
- 人类变更请求必须携带 `x-desk-csrf` 且 `Origin` 与页面同主机。
- 默认拒绝非环回监听；容器模式仅在容器内放开 `0.0.0.0`。请求 `Host` 默认须为环回，或在 `DESK_ALLOWED_HOSTS` 中点名放行。守护进程端点不能指向公网。
- 日志会抹掉 `password=` 等片段；接口响应不返回密码。
- 人类验收接口与代理接口严格分离；代理路由仅认 `Authorization: Bearer`。`GET /api/tasks/:id` 返回 `acceptanceAction`（`accept_task` 对应 `POST /api/tasks/:id/accept`，`approve_final_stage` 对应 `POST /api/tasks/:id/stages/:stageId/approve` 并带 `expectedRunId`，服务端二次核验；为 `null` 表示无可用结单动作）。

发现漏洞请勿开公开 issue，详见 [SECURITY.md](../SECURITY.md)。

## 单任务限时只读分享链接

启用站点口令后（含示例模式），已登录的人可为单张任务的阶段进展生成限时只读链接：

- 地址为 `/share#<token>`：凭据仅放在 URL 片段中，读取时通过 `X-Folio-Share-Token` 请求头传递，不放进查询参数，避免落入反代路径日志。
- 打开链接无需站点口令，也不建立 `folio_session`。无法修改任务、看不到其他任务，也不可下载附件。
- 评论与流程详情（阶段类型、是否自动推进、阶段指令原文）仅在生成时勾选才返回，且 Folio 不会自动打码。
- 完整链接只显示一次；数据库仅存哈希。
- `folio passphrase set` 轮换口令时保留未过期链接；`folio passphrase clear` 在删除口令和会话的同一事务中删除全部链接，重设口令也不会恢复。未设口令时不提供该入口。

## 数据目录与存储

SQLite 数据库位于 `data/desk/desk.sqlite`（示例模式为 `data/demo/desk.sqlite`，容器内为 `/data/desk.sqlite`），保存项目、任务、产物、活动、连接、观察快照、令牌哈希与会话。连接断开后观察快照仍保留，但界面会标注为过期，不显示为实时心跳。

`data/` 已加入 `.gitignore`。可通过 `folio --version`、`GET /health`、`GET /api/meta` 或「设置 → 关于」查看运行版本。

## 已知产品边界

- 回合输出仅保存 `waitForFinish` 的 `lastMessage`，不是完整时间线。
- 刷新时看到空闲、发送前对方恰好启动，这次请求仍可能以 `steer` 送出（忙状态检查发生在发送前的 `refresh`）。
- 会话目录超过约一千条时会被截断，请在 Paseo 中归档不再使用的会话。
- Folio 不提供组织或计费功能，也不自行调用模型。
