/** Display-only suffix. The stored project name is never rewritten. */
export function projectOptionText(name: string, isDefault: boolean, mark: string): string {
  return isDefault ? `${name}${mark}` : name;
}
