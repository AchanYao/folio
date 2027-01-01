import { agentErrors } from "./errors/agent.js";
import { authErrors } from "./errors/auth.js";
import { commonErrors } from "./errors/common.js";
import { connectionErrors } from "./errors/connection.js";
import { dictationErrors } from "./errors/dictation.js";
import { eventErrors } from "./errors/event.js";
import { hostErrors } from "./errors/host.js";
import { fieldTooLongWithLengths, httpErrors } from "./errors/http.js";
import { paseoErrors } from "./errors/paseo.js";
import { permissionProxyErrors } from "./errors/permission-proxy.js";
import { projectErrors } from "./errors/project.js";
import { promptTemplateErrors } from "./errors/prompt-template.js";
import { reviewBriefErrors } from "./errors/review-brief.js";
import { resourceErrors } from "./errors/resource.js";
import { roleErrors } from "./errors/role.js";
import { scheduleErrors } from "./errors/schedule.js";
import { serviceErrors } from "./errors/service.js";
import { setupErrors } from "./errors/setup.js";
import { stageErrors } from "./errors/stage.js";
import { storageErrors } from "./errors/storage.js";
import { taskErrors } from "./errors/task.js";
import { templateErrors } from "./errors/template.js";
import { workflowErrors } from "./errors/workflow.js";
import { workspaceToolsErrors } from "./errors/workspace-tools.js";
import { workspaceTerminalsErrors } from "./errors/workspace-terminals.js";
import { fieldLabelEn } from "./errors/labels.js";
import type { ErrorCatalog, ErrorEntry, ErrorLanguage, ErrorParams } from "./errors/types.js";

export type { ErrorEntry, ErrorLanguage, ErrorParams } from "./errors/types.js";
export { fieldLabelEn };

/**
 * Every business error copy string Folio renders. Keys are stable identifiers:
 * UI wording may change, a key may not, so translations never silently vanish.
 */
export const ERROR_CATALOG = {
  ...commonErrors,
  ...httpErrors,
  ...authErrors,
  ...taskErrors,
  ...agentErrors,
  ...scheduleErrors,
  ...eventErrors,
  ...connectionErrors,
  ...dictationErrors,
  ...projectErrors,
  ...promptTemplateErrors,
  ...reviewBriefErrors,
  ...roleErrors,
  ...workflowErrors,
  ...templateErrors,
  ...stageErrors,
  ...setupErrors,
  ...storageErrors,
  ...paseoErrors,
  ...permissionProxyErrors,
  ...hostErrors,
  ...serviceErrors,
  ...resourceErrors,
  ...workspaceToolsErrors,
  ...workspaceTerminalsErrors,
} as const satisfies ErrorCatalog;

export type ErrorKey = keyof typeof ERROR_CATALOG;

const ERROR_ENTRIES: Record<ErrorKey, ErrorEntry> = ERROR_CATALOG;
const PLACEHOLDER = /\{([^{}]+)\}/g;

export function renderError(key: ErrorKey, language: ErrorLanguage, params?: ErrorParams): string {
  const entry = key === "field.too_long" && params && hasLength(params, "actual") && hasLength(params, "max")
    ? fieldTooLongWithLengths
    : ERROR_ENTRIES[key];
  return interpolate(entry[language], language, params);
}

function hasLength(params: ErrorParams, name: "actual" | "max"): boolean {
  const value = params[name];
  return Object.hasOwn(params, name) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The catalog's optional hint for `key`, rendered in `language`. */
export function renderErrorHint(key: ErrorKey, language: ErrorLanguage, params?: ErrorParams): string | undefined {
  const hint = ERROR_ENTRIES[key].hint;
  return hint ? interpolate(hint[language], language, params) : undefined;
}

/** Plain `{name}` substitution; `{label}` is translated for English. */
function interpolate(template: string, language: ErrorLanguage, params: ErrorParams | undefined): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const field = name.trim();
    if (!Object.hasOwn(params, field)) return match;
    const value = String(params[field]);
    return language === "en" && field === "label" ? fieldLabelEn(value) : value;
  });
}
