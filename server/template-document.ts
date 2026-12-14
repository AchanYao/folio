import { parseTemplateDocument, TemplateDocumentError } from "@shared/template-yaml.js";
import { HttpError } from "./errors.js";

export function wantsYaml(format: string | undefined, accept: string | undefined): boolean {
  if (format === undefined || format === "") return /(?:application|text)\/(?:yaml|x-yaml)/i.test(accept ?? "");
  if (format === "json") return false;
  if (format === "yaml") return true;
  throw new HttpError(400, "bad_format", "format 只能是 json 或 yaml。");
}

export function decodeShareBody(bytes: Uint8Array): unknown {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "bad_json", "模板内容不是合法的 UTF-8 JSON。");
  }
  const trimmed = decoded.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      throw new HttpError(400, "bad_json", "模板内容不是合法的 UTF-8 JSON。");
    }
  }
  try {
    return parseTemplateDocument(decoded);
  } catch (error) {
    if (error instanceof TemplateDocumentError) throw new HttpError(400, "bad_yaml", error.message);
    throw error;
  }
}
