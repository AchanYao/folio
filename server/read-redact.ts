import { effectiveCommentSummary } from "@shared/comment-semantics.js";
import type { AcceptanceChecklistItemDto, CommentMention, TaskEvidenceDto } from "@shared/dto/collaboration.js";
import type {
  ReviewBriefAnnotationDto, ReviewBriefDeliveryReceiptDto, ReviewBriefDetailDto, ReviewBriefSummaryDto,
} from "@shared/dto/review-brief.js";
import type { TaskDto, TaskLinkDto, TaskParentRefDto } from "@shared/dto/task.js";
import type { TaskStageDto } from "@shared/dto/workflow.js";
import { redactSensitiveText } from "./redact.js";
import type { ModelRespawnHandoff, StageRejection } from "./store/stage-runs.js";

export type ReadSecretStore = { knownSecrets(): readonly string[] };

const readBoundary = Symbol("ReadRedactor");
export type ReadRedactor = {
  readonly [readBoundary]: true;
  readonly secrets: readonly string[];
  text(value: string): string;
  nullable(value: string | null): string | null;
  optional(value: string | undefined): string | undefined;
};

export function readRedactor(store: ReadSecretStore): ReadRedactor {
  if (typeof store.knownSecrets !== "function") throw new TypeError("Read redaction requires knownSecrets()");
  const secrets = store.knownSecrets();
  const text = (value: string) => value ? redactSensitiveText(value, secrets) : value;
  return {
    [readBoundary]: true,
    secrets,
    text,
    nullable: (value) => value === null ? null : text(value),
    optional: (value) => value === undefined ? undefined : text(value),
  };
}

export function redactCommentSummary(summary: string | null | undefined, redactedBody: string, redactor: ReadRedactor): string {
  return effectiveCommentSummary(redactor.optional(summary ?? undefined), redactedBody);
}

// Validate each gap against the already-redacted whole. A mask that crosses a
// segment boundary makes offsets ambiguous; don't guess which mention it was.
export function recalibrateCommentMentions(
  mentions: CommentMention[], body: string, redactedBody: string, redactor: ReadRedactor,
): CommentMention[] {
  const changed = body !== redactedBody;
  let original = 0;
  let projected = 0;
  const kept: CommentMention[] = [];
  for (const mention of mentions) {
    const { start, end, label } = mention;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < original || end <= start
      || end > body.length || body.slice(start, end) !== label) return [];
    if (changed) {
      const gap = redactor.text(body.slice(original, start));
      const safeLabel = redactor.text(label);
      const position = projected + gap.length;
      if (!redactedBody.startsWith(gap, projected) || !redactedBody.startsWith(safeLabel, position)) return [];
      projected = position + safeLabel.length;
      if (safeLabel === label) kept.push(position === start ? mention : { ...mention, start: position, end: projected });
    }
    original = end;
  }
  if (!changed) return mentions;
  const tail = redactor.text(body.slice(original));
  return redactedBody.length === projected + tail.length && redactedBody.startsWith(tail, projected) ? kept : [];
}

function briefSummaryFields(brief: ReviewBriefSummaryDto, redact: ReadRedactor) {
  return { stageName: redact.nullable(brief.stageName), title: redact.text(brief.title), bottomLine: redact.text(brief.bottomLine) };
}

export function redactBriefSummary(brief: ReviewBriefSummaryDto, redact: ReadRedactor): ReviewBriefSummaryDto {
  return { ...brief, ...briefSummaryFields(brief, redact) };
}

export function redactBriefAnnotation(annotation: ReviewBriefAnnotationDto, redact: ReadRedactor): ReviewBriefAnnotationDto {
  return {
    ...annotation,
    sectionHeading: redact.text(annotation.sectionHeading),
    quote: redact.text(annotation.quote),
    body: redact.text(annotation.body),
    actorName: redact.text(annotation.actorName),
    addressedBy: redact.nullable(annotation.addressedBy),
  };
}

export function redactBriefDetail(brief: ReviewBriefDetailDto, redact: ReadRedactor): ReviewBriefDetailDto {
  const { revision, revisions, annotations } = brief;
  const summary = briefSummaryFields(brief, redact);
  return {
    ...brief,
    ...summary,
    revision: {
      ...revision,
      title: revision.title === brief.title ? summary.title : redact.text(revision.title),
      bottomLine: revision.bottomLine === brief.bottomLine ? summary.bottomLine : redact.text(revision.bottomLine),
      sections: revision.sections.map((section) => ({
        ...section,
        heading: redact.text(section.heading),
        body: redact.text(section.body),
        ...(section.summary === undefined ? {} : { summary: redact.text(section.summary) }),
      })),
      decisions: revision.decisions.map((decision) => ({
        ...decision,
        prompt: redact.text(decision.prompt),
        ...(decision.context === undefined ? {} : { context: redact.text(decision.context) }),
        options: decision.options.map((option) => ({
          ...option,
          label: redact.text(option.label),
          ...(option.description === undefined ? {} : { description: redact.text(option.description) }),
          pros: option.pros.map(redact.text),
          cons: option.cons.map(redact.text),
        })),
      })),
      changeSummary: redact.text(revision.changeSummary),
      outcomeNote: redact.text(revision.outcomeNote),
      outcomeBy: redact.nullable(revision.outcomeBy),
      actorName: redact.text(revision.actorName),
      choices: revision.choices.map((choice) => ({ ...choice, note: redact.text(choice.note), chosenBy: redact.text(choice.chosenBy) })),
    },
    revisions: revisions.map((item) => ({
      ...item, changeSummary: redact.text(item.changeSummary), outcomeBy: redact.nullable(item.outcomeBy), actorName: redact.text(item.actorName),
    })),
    annotations: annotations.map((annotation) => redactBriefAnnotation(annotation, redact)),
  };
}

export function redactBriefDeliveryReceipt(receipt: ReviewBriefDeliveryReceiptDto, redact: ReadRedactor): ReviewBriefDeliveryReceiptDto {
  return {
    ...receipt,
    ...(receipt.reason === undefined ? {} : { reason: redact.text(receipt.reason) }),
    ...(receipt.hostName === undefined ? {} : { hostName: redact.nullable(receipt.hostName) }),
  };
}

export function redactEvidence(evidence: TaskEvidenceDto, redact: ReadRedactor): TaskEvidenceDto {
  return {
    ...evidence,
    title: redact.text(evidence.title),
    summary: redact.text(evidence.summary),
    command: redact.nullable(evidence.command),
    stageName: redact.nullable(evidence.stageName),
    actorName: redact.text(evidence.actorName),
    filesChanged: evidence.filesChanged.map(redact.text),
    criteriaRefs: evidence.criteriaRefs.map((ref) => ({ ...ref, note: redact.text(ref.note) })),
  };
}

export function redactEvidenceList(evidences: TaskEvidenceDto[], redact: ReadRedactor): TaskEvidenceDto[] {
  return evidences.map((evidence) => redactEvidence(evidence, redact));
}

export function redactAcceptanceChecklist(items: AcceptanceChecklistItemDto[], redact: ReadRedactor): AcceptanceChecklistItemDto[] {
  return items.map((item) => ({ ...item, text: redact.text(item.text) }));
}

export function redactLabelSync(labelSync: { synced: true } | { synced: false; error: string }, redact: ReadRedactor): typeof labelSync {
  return labelSync.synced ? labelSync : { synced: false, error: redact.text(labelSync.error) };
}

export function redactContextTask(task: TaskDto, redact: ReadRedactor): TaskDto {
  return {
    ...task,
    title: redact.text(task.title),
    projectName: redact.text(task.projectName),
    description: redact.text(task.description),
    acceptanceCriteria: redact.text(task.acceptanceCriteria),
    nextAction: redact.text(task.nextAction),
  };
}

export function redactContextStages(stages: TaskStageDto[], redact: ReadRedactor): TaskStageDto[] {
  return stages.map((stage) => ({
    ...stage,
    name: redact.text(stage.name),
    promptTemplate: redact.text(stage.promptTemplate),
    ...(stage.sharedPromptName == null ? {} : { sharedPromptName: redact.text(stage.sharedPromptName) }),
    ...(stage.sharedPromptContent == null ? {} : { sharedPromptContent: redact.text(stage.sharedPromptContent) }),
  }));
}

/** Truncate a redacted string to fit its JSON UTF-8 byte budget, including quotes. */
export function truncateJsonBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(JSON.stringify(value)) <= maxBytes) return value;
  let remaining = maxBytes - 5; // Quotes and the UTF-8 ellipsis.
  if (remaining < 0) return "";
  let end = 0;
  for (const char of value) {
    remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (remaining < 0) break;
    end += char.length;
  }
  return value.slice(0, end) + "…";
}

export function redactTaskParent<T extends TaskParentRefDto>(parent: T, redact: ReadRedactor): T {
  return {
    ...parent,
    title: redact.text(parent.title),
    projectName: redact.text(parent.projectName),
    currentStageName: redact.nullable(parent.currentStageName),
  };
}

export function redactContextLink(link: TaskLinkDto, redact: ReadRedactor): TaskLinkDto {
  return { ...link, unlockStageName: redact.nullable(link.unlockStageName), peer: redactTaskParent(link.peer, redact) };
}

export function redactStageRejection(rejection: StageRejection, redact: ReadRedactor): StageRejection {
  return {
    ...rejection,
    sourceStageName: redact.text(rejection.sourceStageName),
    actorName: redact.text(rejection.actorName),
    reason: redact.text(rejection.reason),
  };
}

export function redactModelRespawnHandoff(handoff: ModelRespawnHandoff, redact: ReadRedactor): ModelRespawnHandoff {
  // Use the same JSON-aware policy as the writer so a rotated dictionary
  // cannot mistake preserved JSON punctuation for a credential value.
  return {
    ...handoff,
    reason: redactSensitiveText(handoff.reason, redact.secrets, "model_handoff"),
    lastMessage: handoff.lastMessage === null ? null : redactSensitiveText(handoff.lastMessage, redact.secrets, "model_handoff"),
  };
}
