import { diffPortableTemplates, summarizePortable } from "@shared/template-diff.js";
import { exportTemplateShare, type TemplateImportPreview } from "@shared/template-share.js";
import type { FolioStore } from "../../store/index.js";
import { httpError } from "../../errors.js";
import { presentTemplate } from "../present.js";

export function importPreviewResponse(store: FolioStore, preview: TemplateImportPreview, targetId: string) {
  const summary = summarizePortable(preview.template);
  if (!targetId) return { ...preview, mode: "create" as const, summary };
  const row = store.templates.getWorkflowTemplate(targetId);
  if (!row) throw httpError(404, "not_found", "template.not_found");
  const current = presentTemplate(store, row);
  const before = exportTemplateShare(current, new Date(0).toISOString()).template;
  const references = store.templates.previewWorkflowTemplateReferences(targetId);
  return {
    ...preview,
    mode: "update" as const,
    summary,
    target: { id: row.id, name: row.name, catalogConnectionId: row.catalog_connection_id, version: row.version },
    diff: diffPortableTemplates(before, preview.template),
    impacts: references?.references ?? null,
    localOverridePositions: current.stages.filter((stage) => stage.connectionId || stage.cwd).map((stage) => stage.position),
  };
}
