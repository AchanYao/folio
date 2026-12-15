import { parseTemplateDocument, TemplateDocumentError } from "@shared/template-yaml.js";
import { HttpError, httpError } from "./errors.js";

export function wantsYaml(format: string | undefined, accept: string | undefined): boolean {
  if (format === undefined || format === "") return /(?:application|text)\/(?:yaml|x-yaml)/i.test(accept ?? "");
  if (format === "json") return false;
  if (format === "yaml") return true;
  throw httpError(400, "bad_format", "template.format");
}

export function decodeShareBody(bytes: Uint8Array): unknown {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw httpError(400, "bad_json", "template.bad_json");
  }
  const trimmed = decoded.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      throw httpError(400, "bad_json", "template.bad_json");
    }
  }
  try {
    return parseTemplateDocument(decoded);
  } catch (error) {
    if (error instanceof TemplateDocumentError) {
      if (error.errorKey) throw httpError(400, "bad_yaml", error.errorKey, error.errorParams);
      throw new HttpError(400, "bad_yaml", error.message);
    }
    throw error;
  }
}
