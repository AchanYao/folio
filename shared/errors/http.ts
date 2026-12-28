import type { ErrorCatalog, ErrorText } from "./types.js";

export const fieldTooLongWithLengths = {
  zh: "{label}太长（当前 {actual} 个字符，上限 {max}）。",
  en: "{label} is too long (length {actual}, max {max}).",
} as const satisfies ErrorText;

/** Validation, request-body and transport errors raised before any handler logic. */
export const httpErrors = {
  "field.must_be_text": { zh: "{label}需要是文字。", en: "{label} must be a string." },
  "field.must_be_boolean": { zh: "{label}需要是布尔值。", en: "{label} must be true or false." },
  "field.wrong_type": { zh: "{label}类型不对。", en: "{label} has the wrong type." },
  "field.required": { zh: "{label}不能为空。", en: "{label} cannot be empty." },
  "field.too_long": { zh: "{label}太长。", en: "{label} is too long." },
  "body.invalid_json": { zh: "请求体不是合法的 JSON。", en: "The request body is not valid JSON." },
  "body.not_object": { zh: "请求体需要是 JSON 对象。", en: "The request body must be a JSON object." },
  "body.json_too_large": { zh: "JSON 请求体超过大小限制。", en: "The JSON request body exceeds the size limit." },
  "body.webhook_invalid_json": { zh: "Webhook 请求体不是合法的 JSON。", en: "The webhook body is not valid JSON." },
  "body.webhook_too_large": { zh: "Webhook 请求体不能超过 1MB。", en: "The webhook request body cannot exceed 1MB." },
  "http.loopback_only": { zh: "Folio 只接受环回地址或已允许的主机名。", en: "Folio only accepts loopback addresses or allowed hostnames." },
  "http.internal": { zh: "服务器内部错误。", en: "Internal server error." },
} as const satisfies ErrorCatalog;
