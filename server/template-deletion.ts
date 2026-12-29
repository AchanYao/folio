import { httpError } from "./errors.js";
import type { TemplateDeleteAudit, TemplateDeleteRecord, TemplateDeleteResult } from "./store/templates.js";

export function deletedTemplateOrThrow(result: TemplateDeleteRecord | null): TemplateDeleteRecord {
  if (!result) throw httpError(404, "not_found", "template.not_found");
  return result;
}

export function finalizeTemplateDeletion(committed: TemplateDeleteRecord, audit: TemplateDeleteAudit): TemplateDeleteResult {
  console.info(JSON.stringify({
    event: "workflow_template_deleted",
    auditId: committed.auditId,
    action: "workflow_template.deleted",
    templateId: committed.deleted.id,
    templateName: committed.deleted.name,
    actorType: audit.actorType,
    actorName: audit.actorName,
    actorTokenId: audit.actorTokenId,
    entry: audit.entry,
    affected: committed.affected,
    createdAt: committed.createdAt,
  }));
  return { deleted: committed.deleted, affected: committed.affected, auditId: committed.auditId };
}
