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
  "token.human_stages": { zh: "客户端令牌必须能够代过纯人工阶段。", en: "Client tokens must be able to pass human-only stages on your behalf." },
  "settings.name_type": { zh: "显示名需要是文字。", en: "Display name must be text." },
  "settings.name_empty": { zh: "显示名不能为空。", en: "Display name cannot be empty." },
  "settings.name_long": { zh: "显示名太长。", en: "Display name is too long." },
  "settings.name_control": { zh: "显示名不能包含换行或控制字符。", en: "Display name cannot contain line breaks or control characters." },
  "share.not_found": { zh: "找不到这条分享链接。", en: "That share link was not found." },
} as const satisfies ErrorCatalog;
