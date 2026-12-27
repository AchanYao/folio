import { renderError, renderErrorHint, type ErrorKey, type ErrorParams } from "@shared/errors.js";

export type HttpErrorOptions = {
  /** Renders the hint from another catalog entry instead of this entry's own hint. */
  hintKey?: ErrorKey;
  hintParams?: ErrorParams;
  /** Explicit English override; wins over the catalog on the human interface. */
  englishMessage?: string;
  details?: Record<string, unknown>;
};

export class HttpError extends Error {
  /** Catalog entry the Chinese message was rendered from, when there is one. */
  errorKey?: ErrorKey;
  errorParams?: ErrorParams;
  hintKey?: ErrorKey;
  hintParams?: ErrorParams;
  details?: Record<string, unknown>;

  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint?: string,
    public englishMessage?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Its message comes from another system, not from Folio's interface copy. */
export class ExternalHttpError extends HttpError {}

/**
 * Builds an `HttpError` from the shared catalog. The Chinese copy is rendered
 * here so legacy human callers and stored errors keep the exact wording; the
 * key travels with the error so English and bilingual responses can render it.
 */
export function httpError(
  status: number,
  code: string,
  key: ErrorKey,
  params?: ErrorParams,
  options?: HttpErrorOptions,
): HttpError {
  const hint = options?.hintKey
    ? renderError(options.hintKey, "zh", options.hintParams)
    : renderErrorHint(key, "zh", params);
  const error = new HttpError(status, code, renderError(key, "zh", params), hint, options?.englishMessage);
  error.errorKey = key;
  error.errorParams = params;
  error.hintKey = options?.hintKey;
  error.hintParams = options?.hintParams;
  error.details = options?.details;
  return error;
}