import { isTaskStatus, type TaskStatus } from "@shared/vocab.js";
import { renderError } from "@shared/errors.js";
import { httpError } from "../errors.js";

export function text(
  value: unknown,
  label: string,
  min: number,
  max: number,
  options?: { english?: boolean },
): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.must_be_text", { label }, english(options, `${label} must be text.`));
  }
  const trimmed = value.trim();
  if (trimmed.length < min) {
    throw httpError(400, "bad_field", "field.required", { label }, english(options, `${label} cannot be empty.`));
  }
  if (trimmed.length > max) {
    const key = "field.too_long";
    const params = { label, actual: trimmed.length, max };
    const override = options?.english === true ? { englishMessage: renderError(key, "en", params) } : undefined;
    throw httpError(400, "bad_field", key, params, override);
  }
  return trimmed;
}

export function requiredText(value: unknown, label: string, options?: { english?: boolean }): string {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "bad_field", "field.required", { label }, english(options, `${label} is required.`));
  }
  return value.trim();
}

export function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw httpError(400, "expected_run_required", "task.expected_run_required");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}

export function parseStatus(value: unknown, via: "patch" | "accept" = "patch"): TaskStatus {
  const status = text(value, "状态", 1, 40);
  if (!isTaskStatus(status)) throw httpError(400, "bad_status", "task.unknown_status");
  if (status === "closed") throw httpError(400, "bad_status", "task.close_dedicated");
  if (status === "done" && via !== "accept") {
    throw httpError(403, "human_accept_required", "task.done_human_only");
  }
  return status;
}

export function optionalId(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  return text(value, label, 1, 80);
}

export function optionalRequiredText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredText(value, label);
}

export function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return text(value, label, 1, max);
}

export function optionalNextAction(value: unknown): string | undefined {
  return value === undefined ? undefined : text(value, "下一步", 0, 500);
}

/** Accepts http(s) URLs, Windows drive-letter absolute paths, and scheme-less local/UNC paths. */
export function artifactHref(value: unknown): string {
  const href = text(value, "链接", 1, 2000);
  if ([...href].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  })) {
    throw httpError(400, "bad_href", "link.bad_href_control");
  }
  const isWindowsDrivePath = /^[a-z]:[\\/]/i.test(href);
  const isHttpUrl = /^https?:\/\//i.test(href);
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !isHttpUrl && !isWindowsDrivePath) {
    throw httpError(400, "bad_href", "link.bad_href_scheme");
  }
  return href;
}

/** The explicit English override the setup wizard and diagnostics keep sending. */
function english(options: { english?: boolean } | undefined, englishMessage: string) {
  return options?.english === true ? { englishMessage } : undefined;
}