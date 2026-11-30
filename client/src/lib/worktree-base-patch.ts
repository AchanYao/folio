/**
 * Project-editor PATCH fragment.
 * Omit when the select is untouched so saving other fields does not write back the
 * snapshot from when the dialog opened. After a change, send that ref, or null for
 * the empty option — including a re-select of the ref the dialog opened with.
 */
export function worktreeBasePatch(touched: boolean, selected: string): { worktreeBase?: string | null } {
  if (!touched) return {};
  return { worktreeBase: selected === "" ? null : selected };
}
