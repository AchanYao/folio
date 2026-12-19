# Store (`server/store/`)

职责：SQLite 持久层。`server/store/index.ts` 打开数据库（WAL、`journal_size_limit`、`foreign_keys=ON`、`busy_timeout`），触发迁移与启动/低峰/停机非阻塞 WAL 截断回收，提供嵌套 `transaction()` 与 `onCommit` 事件/就绪任务冲刷，登记密文脱敏源，并装配 14 个子仓库。

## 公开入口

- `server/store/index.ts` — `FolioStore`。HTTP/域层只通过它访问数据；多步写入必须走 `FolioStore.transaction()`，事件与 commit 监听在提交后统一发布。
- `server/store/migrations/` — `index.ts` 迁移序列、`helpers.ts` 幂等助手，`001-base-schema.ts` … `005-external-event-summary.ts` 全部 DDL 与启动升级。

| 子仓库（均在 `server/store/`） | 文件 |
| --- | --- |
| tasks / workflow / stage-runs / templates | `tasks.ts`, `workflow.ts`, `stage-runs.ts`, `templates.ts` |
| collaboration / connections / auth / audit | `collaboration.ts`, `connections.ts`, `auth.ts`, `audit.ts` |
| events / model-switch / schedule-imports | `events.ts`, `model-switch.ts`, `schedule-imports.ts` |
| settings / setup-proposals / shares | `settings.ts`, `setup-proposals.ts`, `shares.ts` |

## 禁止事项

- 在 `server/store/migrations/` 之外散落 DDL/`ALTER`，或新增不可逆、破坏存量数据的迁移。
- 在 store 内编写 HTTP、Paseo 或状态机编排逻辑。
- 绕过 `FolioStore.transaction()` 拆散多步写与事件提交。
- 持久化未脱敏的密钥或凭据。

## 对应测试

`tests/contract-db-schema.test.ts`、`tests/store-migrations.test.ts`、`tests/store-sub-aggregates.test.ts`、`tests/tasks-store.test.ts`、`tests/workflow-store.test.ts`、`tests/auth-store.test.ts`、`tests/collaboration-store.test.ts`、`tests/connections-store.test.ts`。