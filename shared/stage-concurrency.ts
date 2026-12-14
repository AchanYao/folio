/** Stage-level admission. Project-wide slots stay in the workflow engine. */

export const STAGE_CONCURRENCY_MIN = 1;
export const STAGE_CONCURRENCY_MAX = 100;
export const CONCURRENCY_KEY_MAX = 80;

const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`);

export type StageConcurrencyFields = {
  kind: string;
  id: string;
  sourceStageId: string | null;
  maxConcurrency: number | null;
  concurrencyKey: string | null;
};

export type StageBucket = {
  bucket: string;
  limit: number;
  concurrencyKey: string | null;
};

export type StageAdmission = {
  ok: boolean;
  activeCount: number;
  minActiveLimit: number;
};

/** Blank or whitespace-only keys mean "no shared key". */
export function normalizeConcurrencyKey(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function concurrencyKeyError(value: string): boolean {
  return value.length < 1 || value.length > CONCURRENCY_KEY_MAX || CONTROL.test(value);
}

export function concurrencyLimitError(value: number): boolean {
  return !Number.isInteger(value) || value < STAGE_CONCURRENCY_MIN || value > STAGE_CONCURRENCY_MAX;
}

/**
 * Agent stages only. A key buckets every same-project stage that names it
 * (`maxConcurrency` defaults to 1). A limit without a key buckets by the
 * template stage id, or by the task stage when the stage was not copied
 * from a template.
 */
export function stageBucket(stage: StageConcurrencyFields): StageBucket | null {
  if (stage.kind !== "agent") return null;
  const concurrencyKey = stage.concurrencyKey == null ? null : normalizeConcurrencyKey(stage.concurrencyKey);
  if (concurrencyKey) {
    return { bucket: `key:${concurrencyKey}`, limit: stage.maxConcurrency ?? 1, concurrencyKey };
  }
  if (stage.maxConcurrency != null) {
    return {
      bucket: stage.sourceStageId != null ? `stage:${stage.sourceStageId}` : `task_stage:${stage.id}`,
      limit: stage.maxConcurrency,
      concurrencyKey: null,
    };
  }
  return null;
}

/**
 * A stricter occupant keeps a wider stage out. With nobody in the bucket the
 * candidate's own limit is the only check.
 */
export function stageAdmission(stage: StageConcurrencyFields, occupants: readonly StageConcurrencyFields[]): StageAdmission {
  const mine = stageBucket(stage);
  if (!mine) return { ok: true, activeCount: 0, minActiveLimit: Number.POSITIVE_INFINITY };
  const active = occupants
    .map((item) => stageBucket(item))
    .filter((item): item is StageBucket => item != null && item.bucket === mine.bucket);
  const activeCount = active.length;
  const minActiveLimit = active.reduce((min, item) => Math.min(min, item.limit), Number.POSITIVE_INFINITY);
  return {
    ok: activeCount < mine.limit && activeCount < minActiveLimit,
    activeCount,
    minActiveLimit,
  };
}
