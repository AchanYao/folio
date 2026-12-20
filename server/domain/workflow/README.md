# Workflow Engine (`server/domain/workflow/`)

职责：任务工作流状态机。创建与复用阶段代理、调度与定时、观察 Paseo 回执、提交交付/终止、拒绝与阶段控制、模型切换，全部经由本目录的协作者完成。

## 公开入口

`server/domain/workflow/engine.ts` 的 `WorkflowEngine` 是唯一门面。它持有进程内共享协调（启动锁、turn generation、按 run 串行链、启动对账、就绪任务队列）与请求形入口；每个步骤的实际逻辑在同目录协作者中。

| 协作者（均在 `server/domain/workflow/`） | 职责 |
| --- | --- |
| `engine-core.ts`, `hosts.ts`, `rules.ts` | 门面原语、宿主装配、状态/权限/唤醒纯规则（`assertCanDeliver`、`humanAcceptanceAction`、`stageLimitOf`） |
| `creation.ts`, `creation-binding.ts`, `creation-recovery.ts`, `creation-ledger.ts`, `creation-workspace.ts`, `workspace-placement.ts` | 创建阶段代理、启动身份绑定与提前交付补录、启动对账与目录认领、创建台账、MCP 注入与工作区放置 |
| `agent-reuse.ts`, `provider-continue.ts` | 复用既有代理、跨 provider 原会话续跑（`intent -> armed -> landed`） |
| `scheduling.ts`, `timers.ts` | 就绪任务推进、delay 阶段到期 |
| `observations-commit.ts`, `delivery-commit.ts`, `terminal-commit.ts` | 观察提交、交付后续、终止回执与 run 状态迁移 |
| `rejections.ts`, `stage-controls.ts`, `task-content.ts`, `closure.ts` | 打回、阶段启停/令牌、阶段代理改任务正文、任务关闭 |
| `model-switch-flow.ts`, `model-switch-state.ts` | 模型/提供方切换子流程与其纯状态 |

目录外边界：`server/domain/workflow-observations.ts` 把 Paseo 观测归一为工作流结论；`server/domain/ports/paseo.ts` 定义端口类型；`server/domain/workflow-archive.ts`、`server/domain/workflow-patch.ts` 负责归档与模板补丁。

## 禁止事项

- 直接 import `server/paseo/`、`server/api/present.ts` 或任何路由模块。
- 协作者反向 import `server/domain/workflow/engine.ts`（依赖单向：engine → collaborators → leaf）。
- 代批 Paseo 工具权限；断连时伪造运行态或自动重发未确认的派发。
- 把超时当作取消或完成；忽略过期 turn 回执。

## 对应测试

`tests/workflow-engine.test.ts`、`tests/workflow-completion-and-gating.test.ts`、`tests/workflow-recovery-and-failover.test.ts`、`tests/workflow-reject-and-tokens.test.ts`、`tests/workflow-transport-recovery.test.ts`、`tests/workspace-isolation.test.ts`、`tests/model-switch-workflow.test.ts`、`tests/paseo-port-domain.test.ts`。