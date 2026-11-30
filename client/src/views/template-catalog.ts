export function knownCatalogConnectionId(catalogConnectionId: string, connectionIds: readonly string[]): string {
  if (!catalogConnectionId) return "";
  return connectionIds.includes(catalogConnectionId) ? catalogConnectionId : "";
}

export function catalogConnectionPatch(
  catalogConnectionId: string,
  connectionIds: readonly string[],
): { catalogConnectionId: string } | Record<string, never> {
  const id = knownCatalogConnectionId(catalogConnectionId, connectionIds);
  return id ? { catalogConnectionId: id } : {};
}

export function stageCatalogConnectionId(
  stageConnectionId: string,
  catalogConnectionId: string,
  connectionIds: readonly string[],
): string {
  if (stageConnectionId) return stageConnectionId;
  return knownCatalogConnectionId(catalogConnectionId, connectionIds);
}

export function clearRejectedCatalog<T extends { catalogConnectionId: string }>(editor: T): T {
  if (!editor.catalogConnectionId) return editor;
  return { ...editor, catalogConnectionId: "" };
}

export type TemplateSaveRequest = {
  session: number;
  draft: number;
  templateId: string | null;
};

export type TemplateSaveDecision = "reset" | "adopt-created-id" | "list-only";

// A create that returns after the draft moved must keep the new id, or the next
// submit posts a second template. Later edits stay; another session is left alone.
export function templateSaveDecision(
  editor: { id: string | null } | null,
  session: number,
  draft: number,
  request: TemplateSaveRequest,
): TemplateSaveDecision {
  if (!editor || session !== request.session || editor.id !== request.templateId) return "list-only";
  if (draft !== request.draft) return request.templateId === null ? "adopt-created-id" : "list-only";
  return "reset";
}

export function upsertTemplate<T extends { id: string }>(templates: readonly T[], saved: T): T[] {
  const index = templates.findIndex((item) => item.id === saved.id);
  if (index < 0) return [...templates, saved];
  const next = templates.slice();
  next[index] = saved;
  return next;
}
