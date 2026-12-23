/** Display-only suffixes. The stored project name is never rewritten. */
export function projectOptionText(name: string, isDefault: boolean, mark: string, archived = false, archivedMark = ""): string {
  const withDefault = isDefault ? `${name}${mark}` : name;
  return archived && archivedMark ? `${withDefault}${archivedMark}` : withDefault;
}
