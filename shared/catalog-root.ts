/** Identity of a Paseo project root: trim, unify separators, drop a trailing slash, and keep `/` when the path is only slashes. Case stays distinct. */
export function catalogRootKey(value: string): string {
  const slashed = value.trim().replace(/\\/g, "/");
  const stripped = slashed.replace(/\/+$/, "");
  return stripped || (slashed ? "/" : "");
}
