import type { ChatBinding, ChatCursor, ChatEntry } from "@shared/dto/stage-chat";
import { attributeSessionEntries, attributionRuns, isReuseAnchorEntry, sessionRuns, type RunProof, type SessionAttribution } from "./stage-chat-attribution";
import { runBinding, sessionKey, type SheetRun } from "./stage-chat-types";
import type { SheetFoldEntry, SheetStageFold } from "./sheet-types";

export type HistoryState = {
  binding: ChatBinding | null;
  epoch: string | null;
  entries: ChatEntry[];
  hasOlder: boolean;
  startCursor: ChatCursor | null;
  loading: boolean;
  loaded: boolean;
  unavailableReason: string | null;
};

export type FoldStage = { id: string; name: string; position: number; status?: string; kind?: string };

export type BuildFoldsInput = {
  stages: FoldStage[];
  runs: SheetRun[];
  currentStageId: string | null;
  activeRunId: string | null;
  activeBinding: ChatBinding | null;
  activeEntries: ChatEntry[];
  activeSession: { ordered: SheetRun[]; attribution: SessionAttribution } | null;
  activeHasOlder: boolean;
  history: Record<string, HistoryState>;
  expanded: ReadonlySet<string>;
  hiddenBySession: ReadonlyMap<string, Set<number>>;
  commentBySeqBySession?: ReadonlyMap<string, ReadonlyMap<number, string>>;
  loadingEarlier: boolean;
  isExpanded?: (stageId: string) => boolean;
  onExpand: (stageId: string, run: SheetRun | null, binding: ChatBinding | null) => void;
  onLoadEarlier: (run: SheetRun | null, binding: ChatBinding | null, sameSession: boolean) => void;
};

const NO_SEQS: Set<number> = new Set();

function pickPrimaryRun(runs: SheetRun[], stageId: string, activeRunId: string | null, currentStageId: string | null): SheetRun | null {
  const stageRuns = runs.filter((run) => run.taskStageId === stageId);
  if (stageRuns.length === 0) return null;
  if (stageId === currentStageId && activeRunId) {
    const active = stageRuns.find((run) => run.id === activeRunId);
    if (active) return active;
  }
  return stageRuns
    .slice()
    .sort((left, right) => (left.attempt ?? 0) - (right.attempt ?? 0) || left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id))
    .at(-1) ?? null;
}

function summarize(run: SheetRun | null): string {
  if (!run) return "";
  const text = (run.deliverySummary ?? run.lastMessage ?? "").trim();
  return text.replace(/\s+/g, " ");
}

function collectForRun(
  entries: readonly ChatEntry[],
  attribution: SessionAttribution,
  runId: string,
  hidden: ReadonlySet<number>,
  skipLateWindowRunId: string | null,
  includeUnproven: boolean,
  commentsBySeq?: ReadonlyMap<number, string>,
): { entries: SheetFoldEntry[]; unproven: SheetFoldEntry[] } {
  const proven: SheetFoldEntry[] = [];
  const unproven: SheetFoldEntry[] = [];
  for (const entry of entries) {
    if (isReuseAnchorEntry(entry)) continue;
    const proof: RunProof | undefined = attribution.bySeq.get(entry.seq);
    if (!proof) continue;
    if (hidden.has(entry.seq) && proof.kind !== "late-target") continue;
    if (proof.kind === "run" && proof.runId === runId) {
      proven.push({ key: `fold:${runId}:${entry.seq}`, entry, proof });
    } else if (proof.kind === "late-target" && proof.windowRunId === runId && proof.windowRunId !== skipLateWindowRunId) {
      proven.push({ key: `fold:${runId}:${entry.seq}`, entry, proof, commentId: commentsBySeq?.get(entry.seq) });
    } else if (includeUnproven && proof.kind === "unproven") {
      unproven.push({ key: `fold-unproven:${runId}:${entry.seq}`, entry, proof });
    }
  }
  return { entries: proven, unproven };
}

export function buildFolds(input: BuildFoldsInput): SheetStageFold[] {
  const orderedStages = input.stages.slice().sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
  const folds: SheetStageFold[] = [];
  const stageAttempts = orderedStages.flatMap((stage) => {
    const primary = pickPrimaryRun(input.runs, stage.id, input.activeRunId, input.currentStageId);
    const earlier = input.runs.filter((run) => run.taskStageId === stage.id && run.id !== primary?.id)
      .sort((left, right) => (left.attempt ?? 0) - (right.attempt ?? 0) || left.id.localeCompare(right.id));
    return [...earlier.map((run) => ({ stage, run, earlier: true, key: run.id })), { stage, run: primary, earlier: false, key: stage.id }];
  });
  const foldKeys = new Map(stageAttempts.flatMap(({ run, key }) => run ? [[run.id, key] as const] : []));
  for (const { stage, run, key, earlier } of stageAttempts) {
    const binding = run ? runBinding(run) : null;
    const sameSession = Boolean(binding && input.activeBinding && sessionKey(binding) === sessionKey(input.activeBinding));
    const status: SheetStageFold["status"] = earlier ? "history" : stage.status === "delivered"
      ? "delivered"
      : stage.id === input.currentStageId && input.activeRunId ? "active"
        : run?.finishedAt ? "history" : "pending";
    let entries: SheetFoldEntry[] = [];
    let unproven: SheetFoldEntry[] = [];
    let loading = false;
    let loaded = false;
    let unavailableReason: string | null = null;
    let needsEarlier = false;
    let hasOlder = false;
    const isActiveRun = Boolean(run && input.activeRunId && run.id === input.activeRunId && sameSession);
    if (run && binding && !isActiveRun) {
      if (sameSession && input.activeSession) {
        const hidden = input.hiddenBySession.get(sessionKey(binding)) ?? NO_SEQS;
        const collected = collectForRun(input.activeEntries, input.activeSession.attribution, run.id, hidden, input.activeRunId, false, input.commentBySeqBySession?.get(sessionKey(binding)));
        entries = collected.entries;
        unproven = collected.unproven;
        loaded = true;
        hasOlder = input.activeHasOlder;
        const sessionIds = new Set(input.activeSession.ordered.map((item) => item.id));
        needsEarlier = input.activeSession.attribution.missingAnchorRunIds.some((id) => sessionIds.has(id)) && input.activeHasOlder;
      } else {
        const history = input.history[sessionKey(binding)];
        loading = history?.loading ?? false;
        loaded = history?.loaded ?? false;
        unavailableReason = history?.unavailableReason ?? null;
        hasOlder = history?.hasOlder ?? false;
        if (history?.loaded && history.binding) {
          const sessionOrdered = sessionRuns(input.runs, history.binding);
          const attribution = attributeSessionEntries({
            entries: history.entries,
            runs: attributionRuns(sessionOrdered),
            binding: history.binding,
          });
          let viewerId: string | undefined;
          for (const item of sessionOrdered) if (input.expanded.has(foldKeys.get(item.id) ?? "")) viewerId = item.id;
          viewerId ??= sessionOrdered.at(-1)?.id;
          const hidden = input.hiddenBySession.get(sessionKey(history.binding)) ?? NO_SEQS;
          const collected = collectForRun(history.entries, attribution, run.id, hidden, null, viewerId === run.id, input.commentBySeqBySession?.get(sessionKey(history.binding)));
          entries = collected.entries;
          unproven = collected.unproven;
          needsEarlier = attribution.missingAnchorRunIds.length > 0 && history.hasOlder;
        }
      }
    }
    folds.push({
      key,
      ...(status === "history" ? { attempt: run?.attempt ?? 1 } : {}),
      stageId: stage.id,
      runId: run?.id ?? null,
      name: stage.name,
      position: stage.position,
      status,
      summary: summarize(run),
      time: run?.finishedAt ?? run?.startedAt ?? "",
      entries,
      unproven,
      hasBinding: Boolean(binding),
      loading,
      loaded,
      unavailableReason,
      needsEarlier,
      hasOlder,
      loadingEarlier: sameSession ? input.loadingEarlier : loading,
      expanded: input.expanded.has(key),
      sameSession,
      onExpand: () => input.onExpand(key, run, binding),
      onLoadEarlier: () => input.onLoadEarlier(run, binding, sameSession),
    });
  }
  return folds;
}
