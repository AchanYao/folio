import type { ErrorCatalog } from "./types.js";

/** Sign-in, tokens, profile settings and public share links. */
export const authErrors = {
  "auth.passphrase_disabled": { zh: "当前站点未启用口令。", en: "This site has no passphrase set." },
  "auth.bad_passphrase": { zh: "口令不对。", en: "Incorrect passphrase." },
  "hint.demo_passphrase": { zh: "示例站点口令为 demo-owner。", en: "The demo passphrase is demo-owner." },
  "hint.check_passphrase": { zh: "请核对口令后重试。", en: "Check the passphrase and try again." },
  "auth.session_required": { zh: "需要先登录。", en: "Sign in first." },
  "auth.csrf_invalid": { zh: "缺少或错误的 CSRF 令牌。请刷新页面后再试。", en: "Missing or invalid CSRF token. Refresh the page and try again." },
  "auth.origin_rejected": { zh: "来源不被接受。", en: "Origin not accepted." },
  "auth.origin_mismatch": { zh: "请求来源和 Folio 不是同一个地址。", en: "The request origin is not the same address as Folio." },
  "token.admin_only": { zh: "客户端令牌只支持 admin 权限。", en: "Client tokens only support admin access." },
  "token.scope_mismatch": { zh: "scope 为 admin 时须包含全部 12 项权限。", en: "scope \"admin\" requires all 12 permissions." },
  "token.human_stages": { zh: "客户端令牌必须能够代过纯人工阶段。", en: "Client tokens must be able to pass human-only stages on your behalf." },
  "token.human_stages_mismatch": { zh: "canApproveHumanStages 必须与 workflow:approve_human 权限一致。", en: "canApproveHumanStages must match the workflow:approve_human permission." },
  "token.permissions_conflict": { zh: "permissions 与 preset 不能同时传入。", en: "Pass either permissions or preset, not both." },
  "token.permissions_required": { zh: "请至少选择 1 项权限。", en: "Select at least one permission." },
  "token.permissions_invalid": { zh: "包含未知或不合法的权限项。", en: "Contains an unknown or invalid permission." },
  "token.preset_invalid": { zh: "权限预设不合法。", en: "Invalid permission preset." },
  "token.expiry_choice": { zh: "有效期预设不合法，或与自定义到期时间冲突。", en: "Choose either a valid expiry preset or a custom expiresAt timestamp." },
  "token.expiry_invalid": { zh: "到期时间须为合法的 UTC ISO-8601 时间字符串。", en: "expiresAt must be a valid UTC ISO-8601 timestamp." },
  "token.expiry_range": { zh: "自定义到期时间必须在 1 天至 365 天之间。", en: "Custom expiry must be between 1 day and 365 days from now." },
  "settings.name_type": { zh: "显示名需要是文字。", en: "Display name must be text." },
  "settings.name_empty": { zh: "显示名不能为空。", en: "Display name cannot be empty." },
  "settings.name_long": { zh: "显示名太长。", en: "Display name is too long." },
  "settings.name_control": { zh: "显示名不能包含换行或控制字符。", en: "Display name cannot contain line breaks or control characters." },
  "share.not_found": { zh: "找不到这条分享链接。", en: "That share link was not found." },
} as const satisfies ErrorCatalog;
