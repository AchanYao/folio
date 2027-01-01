# Client Features (`client/src/features/`)

职责：前端功能分片。页面壳在 `client/src/views/`，这里承载功能级状态钩子、子面板、弹窗与双语文案。

## 公开入口

15 个功能目录：`client/src/features/board/`、`client/src/features/common/`、`client/src/features/create/`、`client/src/features/detail/`、`client/src/features/events/`、`client/src/features/hosts/`、`client/src/features/model-switch/`、`client/src/features/overview/`、`client/src/features/schedules/`、`client/src/features/settings/`、`client/src/features/setup/`、`client/src/features/share/`、`client/src/features/shell/`、`client/src/features/templates/`、`client/src/features/workflow/`。

- 功能钩子与面板：如 `client/src/features/shell/app-shell.tsx`（应用壳、全局搜索、会话门、页面路由）、`client/src/features/board/use-board-tasks.ts`（看板查询）、`client/src/features/overview/use-inbox-workspace.ts`（收件箱工作区）、`client/src/features/schedules/schedule-form.tsx`（调度台与表单）、`client/src/features/create/create-dialog.tsx`。
- 26 份文案分片 `client/src/features/<domain>/messages.ts`（含 `board`、`common`、`detail`、`shell` 等；允许无词典目录如 `create/`），由 `client/src/lib/messages.ts` 通过 `import.meta.glob` 自动发现并按域 ASCII 序聚合；各分片通过 `declare module "@/lib/message-entry"` 注册闭合类型 `MessageKey` 并 `export default catalog`。新增功能域**无需**改动 `client/src/lib/messages.ts` 或 `client/src/lib/message-entry.ts`。枚举标签在 `client/src/lib/labels.ts`。
- 新增功能域文案模板：

  ```ts
  import { messageCatalog } from "@/lib/message-entry";

  const catalog = messageCatalog({
    exampleKey: ["中文", "English"],
  });

  declare module "@/lib/message-entry" {
    interface MessageCatalogRegistry {
      "<domain>": typeof catalog;
    }
  }

  export default catalog;
  ```

- 设计 Token 唯一事实源 `client/src/styles/tokens.css`；样式入口 `client/src/styles.css` 只按序 `@import` `client/src/styles/` 分片。

## 禁止事项

- 在页面/组件硬编码中英文界面文案；写入对应功能目录的 `messages.ts` 后运行 `npx vitest run tests/messages-catalog.test.ts --update` 仅更新本域 `tests/contracts/messages/<domain>.json` 快照，再跑一遍不带 `--update` 的校验。
- 在 `client/src/lib/messages.ts` 静态导入或手写登记功能域文案，或在其他文件扩充 `MessageCatalogRegistry`。
- 跨分片重复文案键，或在 `client/src/styles/tokens.css` 之外定义设计 Token。
- 引用 `server/` 或 `cli/`；把口令、Paseo 密码或代理令牌写入 `localStorage`。
- 用嵌套卡片或营销式布局破坏既有密集工作台视觉与宽窄屏检查。

## 对应测试

`tests/messages-catalog.test.ts`、`tests/interface-copy.test.ts`、`tests/interface-language.test.tsx`、`tests/styles-structure.test.ts`、`tests/page-routing-ui.test.tsx`、`tests/board-search-ui.test.tsx`、`tests/inbox-triage-ui.test.tsx`。