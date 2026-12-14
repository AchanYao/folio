/** The only human on a Folio site. Exact, untranslated, never empty. */
export const HUMAN_ACTOR_NAME = "User";

export const DISPLAY_NAME_MAX = 40;

export function displayNameIssue(value: string): "empty" | "long" | "control" | null {
  const name = value.trim();
  if (!name) return "empty";
  if (name.length > DISPLAY_NAME_MAX) return "long";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 31 || code === 127) return "control";
  }
  return null;
}
