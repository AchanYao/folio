import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import { httpError } from "./errors.js";

type TemplateRef = { id: string; name: string };

type TemplateRuleRef = TemplateRef & { matchedRulesCount: number };

export type TemplateReferences = {
  projectDefaults: TemplateRef[];
  eventSourceDefaults: TemplateRef[];
  eventSourceRoutingRules: TemplateRuleRef[];
  unboundPreferenceTaskCount: number;
  boundTaskCount: number;
};

export type TemplateDeleteAudit = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

type TemplateDeleteAffected = {
  clearedProjects: TemplateRef[];
  clearedEventSourceDefaults: TemplateRef[];
  clearedEventSourceRoutingRules: Array<TemplateRef & { clearedRulesCount: number }>;
  unboundPreferenceTaskCount: number;
  boundTaskCount: number;
};

export type TemplateDeleteResult = {
  deleted: TemplateRef;
  affected: TemplateDeleteAffected;
  auditId: string;
};

export type TemplateReferencePreview = {
  template: TemplateRef;
  references: TemplateReferences;
};

// Malformed JSON is left untouched so one bad row cannot abort the delete.
export function stripTemplateIdFromRules(raw: string, templateId: string): { json: string; cleared: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  let cleared = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.templateId === templateId) {
      delete record.templateId;
      cleared += 1;
    }
  }
  if (cleared === 0) return null;
  return { json: JSON.stringify(value), cleared };
}

export function deletedTemplateOrThrow(result: TemplateDeleteResult | null): TemplateDeleteResult {
  if (!result) throw httpError(404, "not_found", "template.not_found");
  return result;
}

export function logWorkflowTemplateDeleted(entry: TemplateDeleteAudit & {
  auditId: string;
  templateId: string;
  templateName: string;
  affected: TemplateDeleteAffected;
  createdAt: string;
}): void {
  console.info(JSON.stringify({
    event: "workflow_template_deleted",
    auditId: entry.auditId,
    action: "workflow_template.deleted",
    templateId: entry.templateId,
    templateName: entry.templateName,
    actorType: entry.actorType,
    actorName: entry.actorName,
    actorTokenId: entry.actorTokenId,
    entry: entry.entry,
    affected: entry.affected,
    createdAt: entry.createdAt,
  }));
}
