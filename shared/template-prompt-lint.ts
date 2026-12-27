import { STAGE_PROMPT_WARN_LENGTH } from "./stage-prompt.js";

export const MIN_PROMPT_SEGMENT_CHARS = 40;
export const MAX_STAGE_PROMPT_CHARS = STAGE_PROMPT_WARN_LENGTH;
export const MAX_DUPLICATES_PER_SCOPE = 20;
export const MAX_MATCHES_PER_DUPLICATE = 10;
export const PROMPT_EXCERPT_MAX_CHARS = 120;

export type PromptLintStageInput = {
  position: number;
  name: string;
  promptTemplate: string;
  effectivePromptLength?: number;
};

export type PromptLintTemplateInput = {
  id: string | null;
  name: string;
  stages: readonly PromptLintStageInput[];
};

export type PromptDuplicateLocation = {
  stagePosition: number;
  stageName: string;
  startLine: number;
  endLine: number;
};

export type PromptCrossMatch = {
  templateId: string;
  templateName: string;
  stagePosition: number;
  stageName: string;
  startLine: number;
  endLine: number;
};

export type IntraTemplatePromptDuplicate = {
  excerpt: string;
  charCount: number;
  /** Number of merged duplicate occurrences inside this template. */
  count: number;
  locations: PromptDuplicateLocation[];
  omittedLocations: number;
};

export type CrossTemplatePromptDuplicate = {
  excerpt: string;
  charCount: number;
  /** Total occurrences across this template and matching external templates. */
  count: number;
  /** Distinct number of templates containing this duplicate block, including this template. */
  templateCount: number;
  locations: PromptDuplicateLocation[];
  omittedLocations: number;
  matches: PromptCrossMatch[];
  omittedMatches: number;
};

export type LongStagePromptWarning = {
  stagePosition: number;
  stageName: string;
  charCount: number;
  threshold: number;
};

export type TemplatePromptCheck = {
  thresholds: {
    minSegmentChars: number;
    maxStagePromptChars: number;
  };
  summary: {
    hasIssues: boolean;
    intraDuplicateCount: number;
    crossDuplicateCount: number;
    longStageCount: number;
    totalIssues: number;
  };
  intraTemplateDuplicates: IntraTemplatePromptDuplicate[];
  omittedIntraDuplicates: number;
  crossTemplateDuplicates: CrossTemplatePromptDuplicate[];
  omittedCrossDuplicates: number;
  longStages: LongStagePromptWarning[];
};

export type AnalyzeTemplatePromptsOptions = {
  minSegmentChars?: number;
  maxStagePromptChars?: number;
  maxDuplicatesPerScope?: number;
  maxMatchesPerDuplicate?: number;
  excerptMaxChars?: number;
};

type PromptSegment = {
  stagePosition: number;
  stageName: string;
  stageSegIndex: number;
  startLine: number;
  endLine: number;
  rawText: string;
  normalized: string;
};

type IndexedExternalSegment = {
  templateId: string;
  templateName: string;
  stagePosition: number;
  stageName: string;
  stageSegIndex: number;
  startLine: number;
  endLine: number;
};

const BLANK_LINE = /^\s*$/;
const FENCE_START = /^\s*(`{3,}|~{3,})/;
const HEADING_LINE = /^\s*#{1,6}\s+/;
const LIST_ITEM_START = /^\s*(?:[-*+•]|\d+[.)、])\s+/;
const INDENTED_CONTINUATION = /^\s+\S/;

function normalizeBlockText(lines: readonly string[], isCode: boolean): string {
  if (isCode) {
    let start = 0;
    let end = lines.length;
    while (start < end && BLANK_LINE.test(lines[start] ?? "")) start += 1;
    while (end > start && BLANK_LINE.test(lines[end - 1] ?? "")) end -= 1;
    return lines
      .slice(start, end)
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n");
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

function segmentStagePrompt(stage: PromptLintStageInput): PromptSegment[] {
  const prompt = stage.promptTemplate ?? "";
  if (prompt.trim().length === 0) return [];
  const lines = prompt.replace(/\r\n?/g, "\n").split("\n");
  const segments: PromptSegment[] = [];
  let i = 0;
  let stageSegIndex = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (BLANK_LINE.test(line)) {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_START.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```";
      const fenceChar = marker[0] ?? "`";
      const fenceLen = marker.length;
      const closePattern = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      const startIndex = i;
      i += 1;
      while (i < lines.length && !closePattern.test(lines[i] ?? "")) {
        i += 1;
      }
      if (i < lines.length) i += 1;
      const slice = lines.slice(startIndex, i);
      segments.push({
        stagePosition: stage.position,
        stageName: stage.name,
        stageSegIndex: stageSegIndex++,
        startLine: startIndex + 1,
        endLine: i,
        rawText: slice.join("\n"),
        normalized: normalizeBlockText(slice, true),
      });
      continue;
    }

    if (HEADING_LINE.test(line)) {
      segments.push({
        stagePosition: stage.position,
        stageName: stage.name,
        stageSegIndex: stageSegIndex++,
        startLine: i + 1,
        endLine: i + 1,
        rawText: line,
        normalized: normalizeBlockText([line.replace(HEADING_LINE, "")], false),
      });
      i += 1;
      continue;
    }

    if (LIST_ITEM_START.test(line)) {
      const startIndex = i;
      const collected = [line.replace(LIST_ITEM_START, "")];
      i += 1;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (
          BLANK_LINE.test(next) ||
          FENCE_START.test(next) ||
          HEADING_LINE.test(next) ||
          LIST_ITEM_START.test(next) ||
          !INDENTED_CONTINUATION.test(next)
        ) {
          break;
        }
        collected.push(next);
        i += 1;
      }
      segments.push({
        stagePosition: stage.position,
        stageName: stage.name,
        stageSegIndex: stageSegIndex++,
        startLine: startIndex + 1,
        endLine: i,
        rawText: lines.slice(startIndex, i).join("\n"),
        normalized: normalizeBlockText(collected, false),
      });
      continue;
    }

    const startIndex = i;
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (BLANK_LINE.test(next) || FENCE_START.test(next) || HEADING_LINE.test(next) || LIST_ITEM_START.test(next)) {
        break;
      }
      i += 1;
    }
    const slice = lines.slice(startIndex, i);
    segments.push({
      stagePosition: stage.position,
      stageName: stage.name,
      stageSegIndex: stageSegIndex++,
      startLine: startIndex + 1,
      endLine: i,
      rawText: slice.join("\n"),
      normalized: normalizeBlockText(slice, false),
    });
  }

  return segments;
}

function excerptOf(rawText: string, maxChars: number): string {
  const flat = rawText.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function compareLocalSlot(a: PromptSegment, b: PromptSegment): number {
  return a.stagePosition - b.stagePosition || a.stageSegIndex - b.stageSegIndex || a.startLine - b.startLine;
}

function compareExternalSlot(a: IndexedExternalSegment, b: IndexedExternalSegment): number {
  return (
    a.templateId.localeCompare(b.templateId) ||
    a.stagePosition - b.stagePosition ||
    a.stageSegIndex - b.stageSegIndex ||
    a.startLine - b.startLine
  );
}

function allLocalAdvanceByOne(prev: readonly PromptSegment[], curr: readonly PromptSegment[]): boolean {
  if (prev.length !== curr.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const p = prev[i];
    const c = curr[i];
    if (!p || !c) return false;
    if (p.stagePosition !== c.stagePosition || c.stageSegIndex !== p.stageSegIndex + 1) return false;
  }
  return true;
}

function allExternalAdvanceByOne(
  prev: readonly IndexedExternalSegment[],
  curr: readonly IndexedExternalSegment[],
): boolean {
  if (prev.length !== curr.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const p = prev[i];
    const c = curr[i];
    if (!p || !c) return false;
    if (p.templateId !== c.templateId || p.stagePosition !== c.stagePosition || c.stageSegIndex !== p.stageSegIndex + 1) {
      return false;
    }
  }
  return true;
}

function compareLocation(a: PromptDuplicateLocation, b: PromptDuplicateLocation): number {
  return a.stagePosition - b.stagePosition || a.startLine - b.startLine || a.endLine - b.endLine;
}

function compareDuplicateOrder(
  a: { count: number; charCount: number; firstLocation: PromptDuplicateLocation },
  b: { count: number; charCount: number; firstLocation: PromptDuplicateLocation },
): number {
  return (
    b.count * b.charCount - a.count * a.charCount ||
    b.charCount - a.charCount ||
    compareLocation(a.firstLocation, b.firstLocation)
  );
}

export function analyzeTemplatePrompts(
  current: PromptLintTemplateInput,
  others: readonly PromptLintTemplateInput[],
  options: AnalyzeTemplatePromptsOptions = {},
): TemplatePromptCheck {
  const minSegmentChars = options.minSegmentChars ?? MIN_PROMPT_SEGMENT_CHARS;
  const maxStagePromptChars = options.maxStagePromptChars ?? MAX_STAGE_PROMPT_CHARS;
  const maxDuplicatesPerScope = options.maxDuplicatesPerScope ?? MAX_DUPLICATES_PER_SCOPE;
  const maxMatchesPerDuplicate = options.maxMatchesPerDuplicate ?? MAX_MATCHES_PER_DUPLICATE;
  const excerptMaxChars = options.excerptMaxChars ?? PROMPT_EXCERPT_MAX_CHARS;

  const sortedStages = [...current.stages].sort((a, b) => a.position - b.position);
  const longStages: LongStagePromptWarning[] = [];
  const localSegments: PromptSegment[] = [];

  for (const stage of sortedStages) {
    const charCount = stage.effectivePromptLength ?? (stage.promptTemplate ?? "").trim().length;
    if (charCount > maxStagePromptChars) {
      longStages.push({
        stagePosition: stage.position,
        stageName: stage.name,
        charCount,
        threshold: maxStagePromptChars,
      });
    }
    for (const segment of segmentStagePrompt(stage)) {
      if (segment.normalized.length >= minSegmentChars) {
        localSegments.push(segment);
      }
    }
  }

  // Group eligible local segments by normalized text.
  const localByNorm = new Map<string, PromptSegment[]>();
  for (const segment of localSegments) {
    const list = localByNorm.get(segment.normalized);
    if (list) list.push(segment);
    else localByNorm.set(segment.normalized, [segment]);
  }
  for (const list of localByNorm.values()) list.sort(compareLocalSlot);

  // Intra-template duplicates (within one stage or across stages).
  const intraSeeds = [...localByNorm.entries()]
    .filter(([, list]) => list.length >= 2)
    .map(([norm, list]) => ({ occurrences: list, norm }))
    .sort((a, b) => compareLocalSlot(a.occurrences[0]!, b.occurrences[0]!));

  const mergedIntra: {
    locations: PromptDuplicateLocation[];
    lastOccurrences: PromptSegment[];
    rawParts: string[];
    charCount: number;
  }[] = [];

  for (const seed of intraSeeds) {
    const prev = mergedIntra[mergedIntra.length - 1];
    if (prev && allLocalAdvanceByOne(prev.lastOccurrences, seed.occurrences)) {
      for (let i = 0; i < prev.locations.length; i += 1) {
        prev.locations[i]!.endLine = seed.occurrences[i]!.endLine;
      }
      prev.lastOccurrences = seed.occurrences;
      prev.rawParts.push(seed.occurrences[0]!.rawText);
      prev.charCount += 1 + seed.norm.length;
    } else {
      mergedIntra.push({
        locations: seed.occurrences.map((occ) => ({
          stagePosition: occ.stagePosition,
          stageName: occ.stageName,
          startLine: occ.startLine,
          endLine: occ.endLine,
        })),
        lastOccurrences: seed.occurrences,
        rawParts: [seed.occurrences[0]!.rawText],
        charCount: seed.norm.length,
      });
    }
  }

  const intraAll: (IntraTemplatePromptDuplicate & { firstLocation: PromptDuplicateLocation })[] = mergedIntra
    .map((group) => {
      const sortedLocations = [...group.locations].sort(compareLocation);
      const count = sortedLocations.length;
      const locations = sortedLocations.slice(0, maxMatchesPerDuplicate);
      return {
        excerpt: excerptOf(group.rawParts.join("\n"), excerptMaxChars),
        charCount: group.charCount,
        count,
        locations,
        omittedLocations: Math.max(0, sortedLocations.length - locations.length),
        firstLocation: sortedLocations[0]!,
      };
    })
    .sort(compareDuplicateOrder);

  // Build external index excluding current template itself.
  const externalIndex = new Map<string, IndexedExternalSegment[]>();
  for (const tpl of others) {
    if (current.id !== null && tpl.id === current.id) continue;
    const templateId = tpl.id ?? "";
    const stages = [...tpl.stages].sort((a, b) => a.position - b.position);
    for (const stage of stages) {
      for (const segment of segmentStagePrompt(stage)) {
        if (segment.normalized.length < minSegmentChars) continue;
        const entry: IndexedExternalSegment = {
          templateId,
          templateName: tpl.name,
          stagePosition: stage.position,
          stageName: stage.name,
          stageSegIndex: segment.stageSegIndex,
          startLine: segment.startLine,
          endLine: segment.endLine,
        };
        const existing = externalIndex.get(segment.normalized);
        if (existing) existing.push(entry);
        else externalIndex.set(segment.normalized, [entry]);
      }
    }
  }
  for (const list of externalIndex.values()) list.sort(compareExternalSlot);

  // Cross-template duplicates with contiguous block merging.
  const crossSeeds = [...localByNorm.entries()]
    .map(([norm, localOccs]) => {
      const extMatches = externalIndex.get(norm);
      if (!extMatches || extMatches.length === 0) return null;
      return { norm, localOccs, extMatches };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => compareLocalSlot(a.localOccs[0]!, b.localOccs[0]!));

  const mergedCross: {
    locations: PromptDuplicateLocation[];
    matches: (PromptCrossMatch & { _templateKey: string })[];
    lastLocal: PromptSegment[];
    lastExternal: IndexedExternalSegment[];
    rawParts: string[];
    charCount: number;
  }[] = [];

  for (const seed of crossSeeds) {
    const prev = mergedCross[mergedCross.length - 1];
    if (
      prev &&
      allLocalAdvanceByOne(prev.lastLocal, seed.localOccs) &&
      allExternalAdvanceByOne(prev.lastExternal, seed.extMatches)
    ) {
      for (let i = 0; i < prev.locations.length; i += 1) {
        prev.locations[i]!.endLine = seed.localOccs[i]!.endLine;
      }
      for (let i = 0; i < prev.matches.length; i += 1) {
        prev.matches[i]!.endLine = seed.extMatches[i]!.endLine;
      }
      prev.lastLocal = seed.localOccs;
      prev.lastExternal = seed.extMatches;
      prev.rawParts.push(seed.localOccs[0]!.rawText);
      prev.charCount += 1 + seed.norm.length;
    } else {
      mergedCross.push({
        locations: seed.localOccs.map((occ) => ({
          stagePosition: occ.stagePosition,
          stageName: occ.stageName,
          startLine: occ.startLine,
          endLine: occ.endLine,
        })),
        matches: seed.extMatches.map((m) => ({
          templateId: m.templateId,
          templateName: m.templateName,
          stagePosition: m.stagePosition,
          stageName: m.stageName,
          startLine: m.startLine,
          endLine: m.endLine,
          _templateKey: m.templateId || m.templateName,
        })),
        lastLocal: seed.localOccs,
        lastExternal: seed.extMatches,
        rawParts: [seed.localOccs[0]!.rawText],
        charCount: seed.norm.length,
      });
    }
  }

  const crossAll: (CrossTemplatePromptDuplicate & { firstLocation: PromptDuplicateLocation })[] = mergedCross
    .map((group) => {
      const sortedLocations = [...group.locations].sort(compareLocation);
      const templateCount = 1 + new Set(group.matches.map((m) => m._templateKey)).size;
      const cleanedMatches: PromptCrossMatch[] = group.matches.map((m) => ({
        templateId: m.templateId,
        templateName: m.templateName,
        stagePosition: m.stagePosition,
        stageName: m.stageName,
        startLine: m.startLine,
        endLine: m.endLine,
      }));
      const count = sortedLocations.length + cleanedMatches.length;
      const locations = sortedLocations.slice(0, maxMatchesPerDuplicate);
      const matches = cleanedMatches.slice(0, maxMatchesPerDuplicate);
      return {
        excerpt: excerptOf(group.rawParts.join("\n"), excerptMaxChars),
        charCount: group.charCount,
        count,
        templateCount,
        locations,
        omittedLocations: Math.max(0, sortedLocations.length - locations.length),
        matches,
        omittedMatches: Math.max(0, cleanedMatches.length - matches.length),
        firstLocation: sortedLocations[0]!,
      };
    })
    .sort(compareDuplicateOrder);

  const intraTemplateDuplicates = intraAll.slice(0, maxDuplicatesPerScope).map(({ firstLocation: _first, ...item }) => item);
  const crossTemplateDuplicates = crossAll.slice(0, maxDuplicatesPerScope).map(({ firstLocation: _first, ...item }) => item);

  const intraDuplicateCount = intraAll.length;
  const crossDuplicateCount = crossAll.length;
  const longStageCount = longStages.length;
  const totalIssues = intraDuplicateCount + crossDuplicateCount + longStageCount;
  const hasIssues = totalIssues > 0;

  return {
    thresholds: {
      minSegmentChars,
      maxStagePromptChars,
    },
    summary: {
      hasIssues,
      intraDuplicateCount,
      crossDuplicateCount,
      longStageCount,
      totalIssues,
    },
    intraTemplateDuplicates,
    omittedIntraDuplicates: Math.max(0, intraDuplicateCount - intraTemplateDuplicates.length),
    crossTemplateDuplicates,
    omittedCrossDuplicates: Math.max(0, crossDuplicateCount - crossTemplateDuplicates.length),
    longStages,
  };
}
