import { isTaskStatus, type TaskStatus } from "@shared/types.js";
import { HttpError } from "../errors.js";

export function text(
  value: unknown,
  label: string,
  min: number,
  max: number,
  options?: { english?: boolean },
): string {
  const english = options?.english === true ? englishText(label) : undefined;
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`, undefined, english?.type);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`, undefined, english?.empty);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`, undefined, english?.long);
  return trimmed;
}

export function requiredText(value: unknown, label: string, options?: { english?: boolean }): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "bad_field", `${label}不能为空。`, undefined, options?.english === true ? `${label} is required.` : undefined);
  }
  return value.trim();
}

export function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}

export function parseStatus(value: unknown, via: "patch" | "accept" = "patch"): TaskStatus {
  const status = text(value, "状态", 1, 40);
  if (!isTaskStatus(status)) throw new HttpError(400, "bad_status", "不认识的状态。");
  if (status === "closed") throw new HttpError(400, "bad_status", "请使用专用关闭操作。");
  if (status === "done" && via !== "accept") {
    throw new HttpError(403, "human_accept_required", "完成只能由人在待验收时点验收通过。");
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

function englishText(label: string): { type: string; empty: string; long: string } {
  return {
    type: `${label} must be text.`,
    empty: `${label} cannot be empty.`,
    long: `${label} is too long.`,
  };
}
