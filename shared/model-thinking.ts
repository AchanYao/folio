export type ThinkingOptionLike = { id: string; label?: string };

const STRENGTH: Record<string, number> = {
  off: 0,
  none: 0,
  auto: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  extra: 6,
  extra_high: 6,
  max: 7,
  ultra: 8,
  persistent: 9,
};

export function thinkingStrength(id: string): number | null {
  const key = id.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(STRENGTH, key) ? STRENGTH[key]! : null;
}

/** Known strengths from high to low; unknown ids keep their original relative order at the end. */
export function sortThinkingOptionsHighToLow<T extends { id: string }>(options: readonly T[]): T[] {
  return options
    .map((option, index) => ({ option, index, rank: thinkingStrength(option.id) }))
    .sort((a, b) => {
      if (a.rank !== null && b.rank !== null) return b.rank - a.rank || a.index - b.index;
      if (a.rank !== null) return -1;
      if (b.rank !== null) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.option);
}

export function highestThinkingOptionId(options: readonly { id: string }[] | null | undefined): string | null {
  if (!options || options.length === 0) return null;
  return sortThinkingOptionsHighToLow(options)[0]?.id ?? null;
}

export function preferredModeIdFromCatalog(
  provider: { modes?: ReadonlyArray<{ id: string; isUnattended?: boolean }> } | null | undefined,
): string | null {
  return provider?.modes?.find((mode) => mode.isUnattended)?.id ?? null;
}