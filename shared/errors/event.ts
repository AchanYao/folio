import type { ErrorCatalog } from "./types.js";

/** External event sources, their routing rules and webhook delivery. */
export const eventErrors = {
  "event.source_disabled": { zh: "事件源已停用。", en: "The event source is disabled." },
  "event.no_webhook_secret": { zh: "这个事件源没有配置 Webhook 密钥。", en: "This event source has no webhook secret configured." },
  "event.bad_signature": { zh: "Webhook 签名无效。", en: "Invalid webhook signature." },
  "event.stage_token_dry_run": { zh: "阶段令牌不能试运行外部事件。", en: "Stage tokens cannot dry-run external events." },
  "event.routing_project_missing": { zh: "路由项目不存在。", en: "Routing project not found." },
  "event.routing_template_missing": { zh: "路由模板不存在。", en: "Routing template not found." },
  "event.limit_range": { zh: "limit 必须是 1 到 200 的整数。", en: "limit must be an integer from 1 to 200." },
} as const satisfies ErrorCatalog;
