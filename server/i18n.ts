import { renderError, renderErrorHint, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import type { ErrorTranslationsDto, ExplainedError, FolioLanguage, LocalizedTextDto } from "@shared/dto/common.js";
import { explainedMeta } from "./paseo/explain.js";

/**
 * Server-side localization for the HTTP interfaces.
 *
 * The request language never changes which error is raised, the status code,
 * the `error.code`, or anything written to the database. It only selects the
 * `message` / `hint` returned to the caller. Human requests honor
 * `x-folio-language`; Agent REST and MCP requests always use standard English
 * (`AGENT_LANGUAGE`); hooks keep the legacy Chinese wording.
 *
 * Every translatable string comes from the shared error catalog: an error that
 * carries no catalog key is shown as-is, because its text came from another
 * system or from stored history.
 */

export type RequestLanguage = { language: FolioLanguage; explicit: boolean };

export const LEGACY_LANGUAGE: RequestLanguage = { language: "zh-CN", explicit: false };

/** Agent REST and Streamable HTTP MCP always answer in standard English. */
export const AGENT_LANGUAGE: RequestLanguage = { language: "en", explicit: false };

/** The English rendering of an error, for callers that compose their own bilingual text. */
export const ENGLISH_REQUEST: RequestLanguage = { language: "en", explicit: true };

type LocalizedErrorBody = LocalizedTextDto & { code: string; translations?: ErrorTranslationsDto; details?: Record<string, unknown> };

/** The parts of an `HttpError` the renderer needs; plain objects are accepted too. */
export type ErrorBodyInput = {
  code: string;
  message: string;
  hint?: string;
  englishMessage?: string;
  errorKey?: ErrorKey;
  errorParams?: ErrorParams;
  hintKey?: ErrorKey;
  hintParams?: ErrorParams;
  details?: Record<string, unknown>;
};

export function requestLanguage(headerValue: string | undefined): RequestLanguage {
  if (headerValue === "zh-CN" || headerValue === "en") return { language: headerValue, explicit: true };
  return LEGACY_LANGUAGE;
}

/** For the initial Web document only; the human API uses requestLanguage. */
export function browserLanguage(acceptLanguage: string | undefined): FolioLanguage {
  let language: FolioLanguage = "en";
  let bestWeight = 0;
  for (const entry of (acceptLanguage ?? "").split(",")) {
    const [tag = "", ...parameters] = entry.split(";");
    const primary = tag.trim().split("-", 1)[0]?.toLowerCase();
    if (primary !== "zh" && primary !== "en") continue;
    const quality = parameters.map((part) => part.trim()).find((part) => /^q(?:\s*=|$)/i.test(part));
    // HTTP qvalues are decimal with at most three fractional digits, unlike Number's input grammar.
    const qvalue = quality?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i)?.[1];
    if (quality !== undefined && qvalue === undefined) continue;
    const weight = qvalue === undefined ? 1 : Number(qvalue);
    if (weight > bestWeight) {
      language = primary === "zh" ? "zh-CN" : "en";
      bestWeight = weight;
      if (weight === 1) break;
    }
  }
  return language;
}

export function errorBody(input: ErrorBodyInput, request: RequestLanguage, external = false): LocalizedErrorBody {
  const base = input.details ? { code: input.code, details: input.details } : { code: input.code };
  const chinese = { message: input.message, hint: input.hint };
  if (external || (!request.explicit && request.language === "zh-CN")) return { ...base, ...chinese };
  const english: LocalizedTextDto = {
    message: input.englishMessage ?? (input.errorKey ? renderError(input.errorKey, "en", input.errorParams) : input.message),
    hint: input.hint === undefined ? undefined : englishHint(input, input.hint),
  };
  if (!request.explicit) {
    return { ...base, message: english.message, ...(english.hint !== undefined ? { hint: english.hint } : {}) };
  }
  const translations = { "zh-CN": chinese, en: english };
  return { ...base, ...translations[request.language], translations };
}

function englishHint(input: ErrorBodyInput, hint: string): string {
  if (input.hintKey) return renderError(input.hintKey, "en", input.hintParams);
  return (input.errorKey ? renderErrorHint(input.errorKey, "en", input.errorParams) : undefined) ?? hint;
}

/**
 * Localizes an explained connection error (already scrubbed by the bridge) for
 * the human interface, keeping both copies so a language switch needs no refetch.
 */
export function explainedErrorBody(input: ExplainedError, request: RequestLanguage): ExplainedError {
  const meta = explainedMeta(input);
  const body = errorBody({
    code: input.code,
    message: input.message,
    hint: input.hint || undefined,
    errorKey: meta?.messageKey,
    errorParams: meta?.messageParams,
    hintKey: meta?.hintKey,
    hintParams: meta?.hintParams,
  }, request);
  return {
    code: body.code,
    message: body.message,
    hint: body.hint ?? input.hint,
    ...(body.translations ? { translations: body.translations } : {}),
  };
}

