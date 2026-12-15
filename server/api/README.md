# HTTP API (`server/api/`)

职责：Hono 路由与 DTO 映射。人类接口用 Cookie + CSRF，代理接口用 Bearer；两者共享呈现与校验，不共享鉴权上下文。

## 公开入口

- `server/api/human/` — 16 个资源路由（`server/api/human/auth.ts`、`settings.ts`、`projects.ts`、`tasks.ts`、`workflow.ts`、`templates.ts`、`template-share-preview.ts`、`comments.ts`、`links.ts`、`attachments.ts`、`connections.ts`、`tokens.ts`、`schedules.ts`、`shares.ts`、`events.ts`、`model-switch.ts`）加 `server/api/human/context.ts`（`FolioAppOptions`、`folio_session`、CSRF 与 JSON 读取），全部由 `server/app.ts` 挂载。
- `server/api/agent/rest.ts` — `/api/agent/v1/` Bearer REST。
- `server/api/agent/mcp.ts` + `server/api/agent/mcp-schemas.ts` + `server/api/agent/mcp-handlers.ts` — Streamable HTTP MCP（`/api/agent/v1/mcp`）；工具名与可见性来自 `shared/agent-tools.ts`。
- `server/api/agent/admin.ts`、`server/api/agent/ops.ts` — 管理 REST 与 MCP 共用的编排。
- `server/api/shared/events.ts`、`server/api/shared/model-switch.ts` — 人类与代理共同挂载的路由。
- `server/api/present.ts` — 唯一 DTO 映射层；`server/http/validate.ts` 提供基础校验；错误走 `server/errors.ts` + `shared/errors.ts`。

## 禁止事项

- 在 `server/http/validate.ts` 外复制基础校验函数。
- 手写中文报错；必须走 `httpError` + `shared/errors/` 词典键。
- 混用人类 Cookie/CSRF 与代理 Bearer 鉴权，或信任请求体的 `role`/`status`。
- 在 `server/domain/` 反向引用 `server/api/present.ts` 或路由模块。
- 恢复 JSON/MCP base64 附件上传，或在响应中泄露密钥。

## 对应测试

`tests/contract-routes.test.ts`、`tests/contract-mcp-tools.test.ts`、`tests/agent-mcp-and-admin.test.ts`、`tests/workflow-human-api.test.ts`、`tests/workflow-security-and-mcp-cli.test.ts`、`tests/http-validate.test.ts`、`tests/errors-guard.test.ts`、`tests/storage-attachments.test.ts`。