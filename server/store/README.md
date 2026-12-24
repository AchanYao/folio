# Store (`server/store/`)

职责：SQLite 持久层。`server/store/index.ts` 打开数据库（WAL、`journal_size_limit`、`foreign_keys=ON`、`busy_timeout`），触发迁移与启动/低峰/停机非阻塞 WAL 截断回收，提供嵌套 `transaction()` 与 `onCommit` 事件/就绪任务冲刷，登记密文脱敏源，并装配 14 个子仓库。

## 公开入口

- `server/store/index.ts` — `FolioStore`。HTTP/域层只通过它访问数据；多步写入必须走 `FolioStore.transaction()`，事件与 commit 监听在提交后统一发布。
- `server/store/migrations/` — `index.ts` 三段式迁移调度与自动发现器、`helpers.ts` 幂等助手、`types.ts` 增量迁移契约类型，以及冻结历史迁移 `001`–`021` 与后续时间戳增量迁移。

## 新增数据库迁移约定

1. **冻结历史基线**：`001-base-schema.ts`（含 `STAGE_COLUMNS`、`STAGE_INDEXES`、`applyBaseSchema`）与 `001`–`021` 顺序编号迁移永久冻结。禁止修改 `001-base-schema.ts` 或新增 `022-*.ts` 等 `^\d{3}-` 编号文件，也不再手工编辑 `index.ts` 注册新迁移。
2. **时间戳命名**：所有新迁移直接放在 `server/store/migrations/`，文件名严格匹配 `YYYYMMDDHHMMSS-<slug>.ts`（14 位 UTC 时间戳且年份 `>= 2026`，小写 kebab-case 标识），启动时按文件名 ASCII 码点升序自动发现执行；目录中出现未在白名单内的文件/子目录或非法导出会立即抛错阻断。
3. **导出与幂等契约**：导出 `export const migration: IncrementalMigration = { id?, mode?, up(db) }`（类型见 `types.ts`）。`up(db)` 必须严格同步（禁止 `async` 或返回 Promise/thenable）且幂等（`CREATE TABLE/INDEX IF NOT EXISTS`、`ensureColumn`、条件守卫回填），不引入跳过表；可选 `id` 若填写须等于去扩展名文件名；`mode` 默认 `"transactional"`，仅重建被外键引用表且须关闭 `foreign_keys` 时用 `"outside_transaction"`，并在 `finally` 中恢复 `PRAGMA foreign_keys = ON` 与 `foreign_key_check`。
4. **三段式执行顺序**：Phase A（冻结旧库引导 `001`–`004`，含旧表重建）→ Phase B（冻结增量 `005`–`021` + 自动发现的时间戳迁移，相邻事务迁移合批，`outside_transaction` 切批并强校验 `foreign_keys === 1`）→ Phase C（`convergeOpenStageRuns`）。
5. **按表结构契约**：表结构契约按表拆分存放在 `tests/contracts/db-schema/<table>.txt`。新增或变更表/列/索引后运行 `npx vitest run tests/contract-db-schema.test.ts --update` 生成或更新对应单表文件，再运行一次不带 `--update` 的 `npx vitest run tests/contract-db-schema.test.ts` 确认与 `sqlite_master` 严格 1-to-1 双射。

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