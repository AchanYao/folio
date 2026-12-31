<div align="center">

<img src="client/public/pwa-icon-192.png" alt="Folio 图标" width="72" height="72" />

# Folio（案牍）

**本机优先的人与多编码代理协同任务台。**

[![Release](https://img.shields.io/github/v/release/AchanYao/folio?style=flat-square&color=5e6ad2)](https://github.com/AchanYao/folio/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/AchanYao/folio/check.yml?branch=main&style=flat-square&label=CI)](https://github.com/AchanYao/folio/actions)
[![Node](https://img.shields.io/badge/node-22.14%2B%20%7C%2024%20LTS%20%7C%2026%2B-339933?style=flat-square)](docs/setup.zh-CN.md#环境要求与-nodejs-版本)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[English](README.md) · [安装与接入](docs/setup.zh-CN.md) · [部署与配置](docs/deployment.zh-CN.md) · [流程模板](docs/workflow-templates.zh-CN.md) · [接口与 MCP](docs/api-reference.zh-CN.md) · [发布记录](https://github.com/AchanYao/folio/releases)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/demo-overview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/demo-overview.png" />
  <img alt="Folio 示例总览页，展示需要你处理收件箱、统计卡片、项目列表与顶部示例提示条" src="docs/screenshots/demo-overview.png" />
</picture>

## 为什么用 Folio

Folio 将多个本机编码代理的工作收拢为可验收的线性任务流，由 `agent`、`human_only` 与 `delay` 三类阶段驱动推进。

- **不是聊天窗，也不是模型运行器。** Folio 负责流程编排、快照与验收，实际执行由你的 Paseo 守护进程完成。
- **自动化绝不代批工具权限。** 工作流、后台任务、MCP 与所有 API 令牌对 Paseo 权限审批物理零可达；可选的站内人类直批默认关闭，仅在开启真实站点口令、宿主机显式授权、纯人类同源会话、逐次一次性确认（高危放行 500ms 长按）及完整审计全部满足时启用。
- **断联不编造状态。** 等待超时不算取消或完成；宿主机断开后旧快照明确标为未确认。
- **不自动重发未确认派发。** 投递结果丢失时保持未知状态，等待你在 Paseo 核实后再决策。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| **工作流与并行隔离** | 启动时固化流程模板快照，支持 Worktree 隔离与跨阶段复用、同阶段 Agent 复用、打回阈值引导及自动归档（[流程模板规则](docs/workflow-templates.zh-CN.md)）。 |
| **全局角色与任务类型** | 可复用的全局角色通过 Paseo 原生 `systemPrompt` 注入；全局单选任务类型贯通看板、筛选与模板。 |
| **结构化审阅与收件箱** | 「需要你处理」收件箱支持按优先级、等最久或阻塞最多排序；人工逐条验收清单与按需结构化证据包解耦。 |
| **Paseo 多宿主机编排** | 保存多台本机 WebSocket 或端到端加密 relay 连接，提供传输、快照、执行三层真实状态。 |
| **MCP、`folio tool` 与 Webhook** | HTTP/stdio MCP、单次 `folio tool` 调用、细粒度 API 令牌权限（含普通会话任务订阅与代订 `session_watches:write`）、25 MiB 流式附件 HTTP 数据面、入站/GitHub Webhook 与签名出站通知（[接口与 MCP](docs/api-reference.zh-CN.md)）。 |
| **本机优先与双语界面** | 默认环回 SQLite 存储，支持简体中文与 English、明暗主题自动切换、可折叠侧栏与可收藏直链。 |

## 快速开始

**macOS、Linux 和 WSL2**（推荐 Node.js 24 LTS，兼容 22.14+ / 26+）：

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

**原生 Windows**（PowerShell 5.1 或 7+）：

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

启停与检查日常站点（`http://127.0.0.1:47321`）：

```bash
folio start
folio status
folio stop
```

从源码运行隔离示例（口令 `demo-owner`，无需真实 Paseo，不写入日常库）：

```bash
npm ci && npm run demo
```

仅装远程 CLI（`FOLIO_CLI_ONLY=1`）、版本固定、Windows 手动编译 SQLite、本机 Paseo 静默探测、relay 配对、口令管理与同名 `folio` 共存详见[安装与 Paseo 接入](docs/setup.zh-CN.md)。

## 工作流一览

```mermaid
flowchart LR
  T["任务（待办）"] --> A["Agent 阶段<br/>（Worktree · MCP / folio tool）"]
  A --> G{"人工门禁 /<br/>审阅简报"}
  G -- "打回重做<br/>（受阈值约束）" --> A
  G -- "验收通过" --> D["完成并自动归档"]
  A -. "autoAdvance: true<br/>（末段自动结单）" .-> D
```

任务在启动流程时固化模板快照。已交付阶段保持历史记录，评论追加不可变并支持 `@阶段` 通知，人工验收清单独立于按需提交的结构化证据。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/demo-task-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/demo-task.png" />
  <img alt="Folio 任务详情页，停在人工验收阶段，展示验收清单、阶段交付摘要与通过/打回操作" src="docs/screenshots/demo-task.png" />
</picture>

## 文档导航

| 专题手册 | 适用内容 |
| --- | --- |
| [安装与 Paseo 接入](docs/setup.zh-CN.md) · [English](docs/setup.md) | 安装选项、Node.js 版本、Paseo 探测与 relay 配对、日常 CLI、源码开发与工作台基础操作。 |
| [部署、配置与安全](docs/deployment.zh-CN.md) · [English](docs/deployment.md) | Docker Compose（`tunnel` 网络、零宿主端口）、全量环境变量、信任边界、只读分享链接、存储与已知边界。 |
| [流程模板规则](docs/workflow-templates.zh-CN.md) · [English](docs/workflow-templates.md) | 快照、迁移、打回上限、自动归档、复用、Worktree、定时等待、评论、`closed` 与旧版派发。 |
| [接口与 MCP 参考](docs/api-reference.zh-CN.md) · [English](docs/api-reference.md) | 鉴权、健康检查、MCP 工具、`/api/agent/v1/*` REST、`folio tool`、上下文预算、流式附件、Webhook 与弃用项。 |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) | 贡献流程、布局检查脚本与漏洞报告策略。 |

## 安全与设计边界

- **默认环回监听：** 监听 `127.0.0.1:47321`；非容器环境拒绝绑定 `0.0.0.0`，`DESK_ALLOWED_HOSTS` 禁止写 `*`。
- **口令与只读分享：** 全新日常站点默认不设口令，通过反代或隧道对外暴露前请用 `folio passphrase set` 启用口令或外层认证。限时只读 `/share#<token>` 仅在启用口令后可用。
- **强门禁人类站内权限代理、不存明文密钥：** 自动化流程、MCP 与所有 `folio_run_`/`desk_` 令牌对 Paseo 工具权限审批零可达，且绝不在 `localStorage` 保存 Paseo 密码或代理令牌。站内人类直批默认关闭（免口令与示例模式硬禁），须显式开启宿主机开关并通过严格非空同源会话、一次性 WYSIWYS 确认挑战（高危 500ms 长按）与审计留痕。残余风险说明：浏览器同源与 API 物理隔离不防同机同用户、具备 shell 或数据目录读权限的本地进程；请将 Folio 数据目录与 Paseo 凭据与不可信代理执行环境隔离。
- **客户端令牌具全局管理权：** 仅将 `desk_` 令牌签发给完全信任的客户端，它可管理全局并代过 `human_only` 阶段。
- **单人工具定位：** 不提供组织、多租户或计费功能，也不自行调用模型。漏洞报告请见 [SECURITY.md](SECURITY.md)。

## 许可证

[MIT](LICENSE) — Copyright (c) 2026 Folio contributors。
参与贡献请见 [CONTRIBUTING.md](CONTRIBUTING.md)。
