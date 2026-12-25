import { Document, parseAllDocuments, Scalar, YAMLMap, YAMLSeq, type YAMLError } from "yaml";
import { renderError, type ErrorKey, type ErrorParams } from "@shared/errors.js";

const PARSE = { schema: "core" as const, uniqueKeys: true, maxAliasCount: 50, version: "1.2" as const, logLevel: "silent" as const };

export class TemplateDocumentError extends Error {
  readonly line: number | null;
  readonly column: number | null;
  /** Catalog entry behind the fixed copy; a parser detail stays in `message`. */
  errorKey?: ErrorKey;
  errorParams?: ErrorParams;

  constructor(message: string, line: number | null, column: number | null) {
    super(message);
    this.name = "TemplateDocumentError";
    this.line = line;
    this.column = column;
  }
}

function catalogError(key: ErrorKey): TemplateDocumentError {
  const error = new TemplateDocumentError(renderError(key, "zh"), null, null);
  error.errorKey = key;
  return error;
}

export function stringifyTemplateShare(value: unknown): string {
  const doc = new Document(toNode(value));
  return doc.toString({ lineWidth: 0, collectionStyle: "block" });
}

export function parseTemplateDocument(text: string): unknown {
  let docs;
  try {
    docs = parseAllDocuments(text, PARSE);
  } catch (error) {
    throw documentError(error);
  }
  if (docs.length !== 1) throw catalogError("template.yaml_single_document");
  const doc = docs[0];
  if (!doc) throw catalogError("template.yaml_empty");
  const failure = doc.errors[0];
  if (failure) throw documentError(failure);
  if (doc.contents == null) throw catalogError("template.yaml_empty");
  try {
    return doc.toJS({ maxAliasCount: PARSE.maxAliasCount });
  } catch (error) {
    throw documentError(error);
  }
}

function toNode(value: unknown): Scalar | YAMLMap | YAMLSeq {
  if (value === null || typeof value === "boolean" || typeof value === "number") return new Scalar(value);
  if (typeof value === "string") {
    const scalar = new Scalar(value);
    if (value.includes("\n")) scalar.type = Scalar.BLOCK_LITERAL;
    return scalar;
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) seq.add(toNode(item));
    return seq;
  }
  if (value && typeof value === "object") {
    const map = new YAMLMap();
    for (const [key, item] of Object.entries(value)) map.set(key, toNode(item));
    return map;
  }
  throw catalogError("template.yaml_unexportable");
}

function documentError(error: unknown): TemplateDocumentError {
  if (error instanceof TemplateDocumentError) return error;
  const yaml = error as Partial<YAMLError> | null;
  const pos = Array.isArray(yaml?.linePos) ? yaml.linePos[0] : undefined;
  const line = pos && Number.isInteger(pos.line) ? pos.line : null;
  const column = pos && Number.isInteger(pos.col) ? pos.col : null;
  const detail = yaml && typeof yaml.message === "string" && yaml.message.trim() ? yaml.message.trim() : null;
  const located = line != null && column != null;
  const key: ErrorKey = detail
    ? located ? "template.yaml_parse_located" : "template.yaml_parse_failed"
    : located ? "template.yaml_unparseable_located" : "template.yaml_unparseable";
  const params: ErrorParams | undefined = located || detail
    ? { ...(located ? { line, column } : {}), ...(detail ? { detail } : {}) }
    : undefined;
  // The parser's own detail is another system's copy, so it stays pass-through.
  const result = new TemplateDocumentError(renderError(key, "zh", params), line, column);
  result.errorKey = key;
  result.errorParams = params;
  return result;
}
