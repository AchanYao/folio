import { HttpError, httpError } from "./errors.js";

/** Inbound webhook body cap, applied before signature checks. Independent of shared MAX_JSON_BYTES so internal or template limits can grow without widening unsigned hooks. */
export const MAX_HOOK_BYTES = 1024 * 1024;

/** Catalog-built error to throw, or a literal message kept for direct callers. */
export type BodyLimitError = HttpError | string;

export async function readBoundedBody(req: Request, maxBytes: number, tooLarge: BodyLimitError): Promise<Buffer> {
  const stream = req.body;
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw typeof tooLarge === "string" ? new HttpError(413, "too_large", tooLarge) : tooLarge;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonObject(
  req: Request,
  maxBytes: number,
  tooLarge?: BodyLimitError,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBody(req, maxBytes, tooLarge ?? httpError(413, "too_large", "body.json_too_large"));
  let value: unknown;
  try {
    const text = bytes.length === 0 ? "" : bytes.toString("utf8");
    if (allowEmpty && !text.trim()) return {};
    value = text.trim() ? (JSON.parse(text) as unknown) : null;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw httpError(400, "bad_json", "body.invalid_json");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_json", "body.not_object");
  }
  return value as Record<string, unknown>;
}