import { HttpError } from "../errors.js";

export function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}

export function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}
