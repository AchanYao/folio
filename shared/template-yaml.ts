import { Document, parseAllDocuments, Scalar, YAMLMap, YAMLSeq, type YAMLError } from "yaml";

const PARSE = { schema: "core" as const, uniqueKeys: true, maxAliasCount: 50, version: "1.2" as const, logLevel: "silent" as const };

export class TemplateDocumentError extends Error {
  readonly line: number | null;
  readonly column: number | null;

  constructor(message: string, line: number | null, column: number | null) {
    super(message);
    this.name = "TemplateDocumentError";
    this.line = line;
    this.column = column;
  }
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
  if (docs.length !== 1) throw new TemplateDocumentError("YAML 只能包含一个文档。", null, null);
  const doc = docs[0];
  if (!doc) throw new TemplateDocumentError("YAML 文档是空的。", null, null);
  const failure = doc.errors[0];
  if (failure) throw documentError(failure);
  if (doc.contents == null) throw new TemplateDocumentError("YAML 文档是空的。", null, null);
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
  throw new TemplateDocumentError("模板含有无法导出的值。", null, null);
}

function documentError(error: unknown): TemplateDocumentError {
  if (error instanceof TemplateDocumentError) return error;
  const yaml = error as Partial<YAMLError> | null;
  const pos = Array.isArray(yaml?.linePos) ? yaml.linePos[0] : undefined;
  const line = pos && Number.isInteger(pos.line) ? pos.line : null;
  const column = pos && Number.isInteger(pos.col) ? pos.col : null;
  const detail = yaml && typeof yaml.message === "string" && yaml.message.trim() ? yaml.message.trim() : "无法解析。";
  const where = line != null && column != null ? `第 ${line} 行第 ${column} 列：` : "";
  return new TemplateDocumentError(`YAML ${where}${detail}`, line, column);
}
