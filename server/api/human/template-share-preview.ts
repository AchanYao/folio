import { roleNameKey } from "@shared/dto/role.js";
import { diffPortableTemplates, reuseStageIds, summarizePortable } from "@shared/template-diff.js";
import {
  exportTemplateShare,
  type PortableStage,
  type TemplateImportPreview,
  type TemplateImportRoleMatch,
} from "@shared/template-share.js";
import type { WorkflowStageDto } from "@shared/dto/workflow.js";
import type { FolioStore } from "../../store/index.js";
import { httpError } from "../../errors.js";
import { presentTemplate } from "../present.js";

export function importPreviewResponse(store: FolioStore, preview: TemplateImportPreview, targetId: string) {
  const summary = summarizePortable(preview.template);
  const localRolesByKey = new Map(
    store.roles.listAllRoleSummaries().map((role) => [roleNameKey(role.name), role]),
  );
  if (!targetId) {
    const roleMatches = computeCreateRoleMatches(preview.template.stages, localRolesByKey);
    return { ...preview, mode: "create" as const, summary, roleMatches };
  }
  const row = store.templates.getWorkflowTemplate(targetId);
  if (!row) throw httpError(404, "not_found", "template.not_found");
  const current = presentTemplate(store, row);
  const before = exportTemplateShare(current, new Date(0).toISOString()).template;
  const { roleMatches, effectiveStages } = computeUpdateRoleMatches(
    current.stages,
    preview.template.stages,
    localRolesByKey,
  );
  const references = store.templates.previewWorkflowTemplateReferences(targetId);
  return {
    ...preview,
    mode: "update" as const,
    summary,
    roleMatches,
    target: { id: row.id, name: row.name, catalogConnectionId: row.catalog_connection_id, version: row.version },
    diff: diffPortableTemplates(before, { ...preview.template, stages: effectiveStages }),
    impacts: references?.references ?? null,
    localOverridePositions: current.stages.filter((stage) => stage.connectionId || stage.cwd).map((stage) => stage.position),
  };
}

function computeCreateRoleMatches(
  stages: readonly PortableStage[],
  localRolesByKey: ReadonlyMap<string, { id: string; name: string }>,
): TemplateImportRoleMatch[] {
  const matches: TemplateImportRoleMatch[] = [];
  for (const stage of stages) {
    if (stage.kind !== "agent" || !stage.roleName) continue;
    const hit = localRolesByKey.get(roleNameKey(stage.roleName));
    matches.push({
      position: stage.position,
      stageName: stage.name,
      roleName: stage.roleName,
      status: hit ? "matched" : "unmatched",
      matchedRoleId: hit?.id ?? null,
      matchedRoleName: hit?.name ?? null,
    });
  }
  return matches;
}

function computeUpdateRoleMatches(
  currentStages: readonly WorkflowStageDto[],
  incomingStages: readonly PortableStage[],
  localRolesByKey: ReadonlyMap<string, { id: string; name: string }>,
): { roleMatches: TemplateImportRoleMatch[]; effectiveStages: PortableStage[] } {
  const reusedIds = reuseStageIds(currentStages, incomingStages);
  const currentById = new Map(currentStages.map((stage) => [stage.id, stage]));
  const roleMatches: TemplateImportRoleMatch[] = [];
  const effectiveStages: PortableStage[] = incomingStages.map((stage, index) => {
    if (stage.kind !== "agent") return stage;
    const matchedId = reusedIds[index];
    const prev = matchedId ? currentById.get(matchedId) : undefined;
    const prevRoleId = prev?.roleId ?? null;
    const prevRoleName = prev?.roleName ?? null;
    if (stage.roleName) {
      const hit = localRolesByKey.get(roleNameKey(stage.roleName));
      if (!hit) {
        roleMatches.push({
          position: stage.position,
          stageName: stage.name,
          roleName: stage.roleName,
          status: "unmatched",
          matchedRoleId: null,
          matchedRoleName: null,
          previousRoleId: prevRoleId,
          previousRoleName: prevRoleName,
        });
        const { roleName: _unused, ...withoutRole } = stage;
        return withoutRole;
      }
      const unchanged = prevRoleId === hit.id;
      roleMatches.push({
        position: stage.position,
        stageName: stage.name,
        roleName: stage.roleName,
        status: unchanged ? "matched" : prev ? "changed" : "matched",
        matchedRoleId: hit.id,
        matchedRoleName: hit.name,
        previousRoleId: prevRoleId,
        previousRoleName: prevRoleName,
      });
      return { ...stage, roleName: hit.name };
    }
    if (prevRoleId) {
      roleMatches.push({
        position: stage.position,
        stageName: stage.name,
        roleName: null,
        status: "preserved",
        matchedRoleId: prevRoleId,
        matchedRoleName: prevRoleName,
        previousRoleId: prevRoleId,
        previousRoleName: prevRoleName,
      });
      return prevRoleName ? { ...stage, roleName: prevRoleName } : stage;
    }
    return stage;
  });
  return { roleMatches, effectiveStages };
}
