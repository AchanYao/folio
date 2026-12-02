export const MAX_REJECT_LIMIT_PROMPT = 4000;

export function rejectHardLimit(softLimit: number): number {
  return softLimit * 2;
}
