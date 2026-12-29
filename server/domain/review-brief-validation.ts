import { createHash } from "node:crypto";
import { truncateText } from "@shared/comment-semantics.js";
import {
  REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP,
  REVIEW_BRIEF_MAX_BYTES,
  REVIEW_BRIEF_MAX_DECISIONS,
  REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES,
  REVIEW_BRIEF_MAX_OPTIONS,
  REVIEW_BRIEF_MAX_PROS_CONS,
  REVIEW_BRIEF_MAX_SECTIONS,
  type ReviewBriefAnnotationDto,
  type ReviewBriefAttachmentDto,
  type ReviewBriefDecisionChoiceDto,
  type ReviewBriefDecisionDto,
  type ReviewBriefDecisionOptionDto,
  type ReviewBriefDetailDto,
  type ReviewBriefRevisionDto,
  type ReviewBriefSectionDto,
  type ReviewBriefSummaryDto,
  type StageContextReviewBriefDto,
} from "@shared/dto/review-brief.js";
import {
  isReviewBriefAction,
  isReviewBriefAnnotationAnchor,
  isReviewBriefApprovalEffect,
  isReviewBriefKind,
  isReviewBriefStatus,
  type ReviewBriefAction,
  type ReviewBriefAnnotationAnchor,
  type ReviewBriefApprovalEffect,
  type ReviewBriefKind,
  type ReviewBriefStatus,
} from "@shared/vocab.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import type { ReadRedactor } from "../read-redact.js";
import {
  parseReviewBriefAttachmentIds,
  parseReviewBriefAttachmentIdsJson,
  resolveReviewBriefAttachments,
} from "./review-brief-attachments.js";
import type { FolioStore } from "../store/index.js";
import type {
  ReviewBriefAnnotationRow,
  ReviewBriefDecisionRow,
  ReviewBriefRevisionRow,
  ReviewBriefRow,
} from "../store/review-briefs.js";
import type { TaskStageRow } from "../store/workflow.js";

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
const REVIEW_BRIEF_MAX_ADDRESSED_IDS = 100;

export type NormalizedBriefPayload = {
  kind: ReviewBriefKind;
  title: string;
  bottomLine: string;
  approvalEffect: ReviewBriefApprovalEffect | null;
  sections: ReviewBriefSectionDto[];
  decisions: ReviewBriefDecisionDto[];
  attachmentIds: string[];
  changeSummary: string;
  addressedAnnotationIds: string[];
};

export type NormalizedChoiceInput = {
  decisionId: string;
  optionId: string;
  note: string;
};

export type NormalizedAnnotationInput = {
  anchorType: ReviewBriefAnnotationAnchor;
  sectionId: string | null;
  sectionHeading: string;
  quote: string;
  body: string;
};

export type NormalizedDecidePayload = {
  action: ReviewBriefAction;
  expectedStageId: string | null;
  expectedRunId: string | null;
  expectedRev: number;
  expectedStatus: ReviewBriefStatus;
  idempotencyKey: string | null;
  choices: NormalizedChoiceInput[];
  annotations: NormalizedAnnotationInput[];
  note: string;
  targetStageId: string | null;
  notifyCurrentRun: boolean;
  payloadHash: string;
  batchBytes: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function maybeRedact(value: string, redact: boolean, secrets: readonly string[]): string {
  return redact ? redactSensitiveText(value, secrets) : value;
}

function trimBounded(value: unknown, min: number, max: number, errorKey: "review_brief.bad_section" | "review_brief.bad_decision" | "review_brief.bad_note" | "review_brief.bad_choice_note" | "review_brief.bad_annotation" | "field.required" | "field.too_long", label?: string): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", errorKey, label ? { label } : undefined);
  }
  const trimmed = value.trim();
  if (trimmed.length < min) {
    throw httpError(400, "bad_field", errorKey, label ? { label } : undefined);
  }
  if (trimmed.length > max) {
    throw httpError(400, "bad_field", errorKey, label ? { label } : undefined);
  }
  return trimmed;
}

function parseAutoUniqueId(raw: unknown, prefix: string, used: Set<string>, errorKey: "review_brief.bad_section" | "review_brief.bad_decision"): string {
  if (raw !== undefined && raw !== null && raw !== "") {
    if (typeof raw !== "string" || !ID_PATTERN.test(raw.trim())) {
      throw httpError(400, "bad_field", errorKey);
    }
    const id = raw.trim();
    if (used.has(id)) throw httpError(400, "bad_field", errorKey);
    used.add(id);
    return id;
  }
  let seq = used.size + 1;
  while (used.has(`${prefix}${seq}`)) seq += 1;
  const generated = `${prefix}${seq}`;
  used.add(generated);
  return generated;
}

function parseProConList(raw: unknown, redact: boolean, secrets: readonly string[]): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > REVIEW_BRIEF_MAX_PROS_CONS) {
    throw httpError(400, "bad_field", "review_brief.bad_decision");
  }
  return raw.map((item) => {
    const trimmed = trimBounded(item, 1, 300, "review_brief.bad_decision");
    return maybeRedact(trimmed, redact, secrets);
  });
}

export function normalizeBriefPayload(
  raw: Record<string, unknown>,
  options: {
    mode: "review" | "informational";
    defaultTitle: string;
    redact: boolean;
    knownSecrets: readonly string[];
  },
): NormalizedBriefPayload {
  const { mode, defaultTitle, redact, knownSecrets } = options;
  const rawPayloadBytes = Buffer.byteLength(
    JSON.stringify({
      title: raw.title ?? "",
      bottomLine: raw.bottomLine ?? "",
      sections: raw.sections ?? [],
      decisions: raw.decisions ?? [],
      attachmentIds: raw.attachmentIds ?? [],
      changeSummary: raw.changeSummary ?? "",
    }),
    "utf8",
  );
  if (rawPayloadBytes > REVIEW_BRIEF_MAX_BYTES) {
    throw httpError(400, "brief_too_large", "review_brief.too_large");
  }
  const rawKind = raw.kind === undefined || raw.kind === null ? "decision" : raw.kind;
  if (typeof rawKind !== "string" || !isReviewBriefKind(rawKind)) {
    throw httpError(400, "bad_field", "review_brief.bad_kind");
  }
  const kind: ReviewBriefKind = rawKind;

  let approvalEffect: ReviewBriefApprovalEffect | null = null;
  if (mode === "informational") {
    if (raw.approvalEffect !== undefined && raw.approvalEffect !== null) {
      throw httpError(400, "bad_field", "review_brief.informational_no_decisions");
    }
    if (raw.decisions !== undefined && raw.decisions !== null) {
      if (!Array.isArray(raw.decisions) || raw.decisions.length > 0) {
        throw httpError(400, "bad_field", "review_brief.informational_no_decisions");
      }
    }
  } else {
    if (typeof raw.approvalEffect !== "string" || !isReviewBriefApprovalEffect(raw.approvalEffect)) {
      throw httpError(400, "bad_field", "review_brief.bad_approval_effect");
    }
    approvalEffect = raw.approvalEffect;
  }

  let title: string;
  if (raw.title === undefined || raw.title === null || (typeof raw.title === "string" && raw.title.trim() === "")) {
    title = defaultTitle.trim().slice(0, 200) || "Review brief";
  } else {
    if (typeof raw.title !== "string") throw httpError(400, "bad_field", "field.required", { label: "title" });
    const trimmed = raw.title.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      throw httpError(400, "bad_field", "field.too_long", { label: "title" });
    }
    title = trimmed;
  }
  title = maybeRedact(title, redact, knownSecrets);

  if (typeof raw.bottomLine !== "string" || raw.bottomLine.trim().length < 1) {
    throw httpError(400, "bad_field", "field.required", { label: "bottomLine" });
  }
  if (raw.bottomLine.trim().length > 400) {
    throw httpError(400, "bad_field", "field.too_long", { label: "bottomLine" });
  }
  const bottomLine = maybeRedact(raw.bottomLine.trim(), redact, knownSecrets);

  if (!Array.isArray(raw.sections) || raw.sections.length < 1 || raw.sections.length > REVIEW_BRIEF_MAX_SECTIONS) {
    throw httpError(400, "bad_field", "review_brief.bad_section");
  }
  const sectionIds = new Set<string>();
  const sections: ReviewBriefSectionDto[] = raw.sections.map((entry) => {
    if (!isRecord(entry)) throw httpError(400, "bad_field", "review_brief.bad_section");
    const id = parseAutoUniqueId(entry.id, "s", sectionIds, "review_brief.bad_section");
    const heading = maybeRedact(trimBounded(entry.heading, 1, 200, "review_brief.bad_section"), redact, knownSecrets);
    const body = maybeRedact(trimBounded(entry.body, 1, 20000, "review_brief.bad_section"), redact, knownSecrets);
    let summary: string | undefined;
    if (entry.summary !== undefined && entry.summary !== null) {
      if (typeof entry.summary !== "string" || entry.summary.trim().length > 300) {
        throw httpError(400, "bad_field", "review_brief.bad_section");
      }
      const trimmed = entry.summary.trim();
      if (trimmed) summary = maybeRedact(trimmed, redact, knownSecrets);
    }
    let collapsedByDefault: boolean | undefined;
    if (entry.collapsedByDefault !== undefined) {
      if (typeof entry.collapsedByDefault !== "boolean") {
        throw httpError(400, "bad_field", "review_brief.bad_section");
      }
      collapsedByDefault = entry.collapsedByDefault;
    }
    return {
      id,
      heading,
      body,
      ...(summary !== undefined ? { summary } : {}),
      ...(collapsedByDefault !== undefined ? { collapsedByDefault } : {}),
    };
  });

  const decisions: ReviewBriefDecisionDto[] = [];
  if (mode === "review" && raw.decisions !== undefined && raw.decisions !== null) {
    if (!Array.isArray(raw.decisions) || raw.decisions.length > REVIEW_BRIEF_MAX_DECISIONS) {
      throw httpError(400, "bad_field", "review_brief.bad_decision");
    }
    const decisionIds = new Set<string>();
    for (const entry of raw.decisions) {
      if (!isRecord(entry)) throw httpError(400, "bad_field", "review_brief.bad_decision");
      const id = parseAutoUniqueId(entry.id, "d", decisionIds, "review_brief.bad_decision");
      const prompt = maybeRedact(trimBounded(entry.prompt, 1, 400, "review_brief.bad_decision"), redact, knownSecrets);
      let context: string | undefined;
      if (entry.context !== undefined && entry.context !== null) {
        if (typeof entry.context !== "string" || entry.context.trim().length > 1000) {
          throw httpError(400, "bad_field", "review_brief.bad_decision");
        }
        const trimmed = entry.context.trim();
        if (trimmed) context = maybeRedact(trimmed, redact, knownSecrets);
      }
      if (!Array.isArray(entry.options) || entry.options.length < 2 || entry.options.length > REVIEW_BRIEF_MAX_OPTIONS) {
        throw httpError(400, "bad_field", "review_brief.bad_decision");
      }
      const optionIds = new Set<string>();
      const optionsList: ReviewBriefDecisionOptionDto[] = entry.options.map((opt) => {
        if (!isRecord(opt)) throw httpError(400, "bad_field", "review_brief.bad_decision");
        const optId = parseAutoUniqueId(opt.id, "o", optionIds, "review_brief.bad_decision");
        const label = maybeRedact(trimBounded(opt.label, 1, 160, "review_brief.bad_decision"), redact, knownSecrets);
        let description: string | undefined;
        if (opt.description !== undefined && opt.description !== null) {
          if (typeof opt.description !== "string" || opt.description.trim().length > 800) {
            throw httpError(400, "bad_field", "review_brief.bad_decision");
          }
          const trimmed = opt.description.trim();
          if (trimmed) description = maybeRedact(trimmed, redact, knownSecrets);
        }
        let recommended: boolean | undefined;
        if (opt.recommended !== undefined) {
          if (typeof opt.recommended !== "boolean") {
            throw httpError(400, "bad_field", "review_brief.bad_decision");
          }
          recommended = opt.recommended;
        }
        const pros = parseProConList(opt.pros, redact, knownSecrets);
        const cons = parseProConList(opt.cons, redact, knownSecrets);
        return {
          id: optId,
          label,
          ...(description !== undefined ? { description } : {}),
          ...(recommended !== undefined ? { recommended } : {}),
          pros,
          cons,
        };
      });
      decisions.push({
        id,
        prompt,
        ...(context !== undefined ? { context } : {}),
        options: optionsList,
      });
    }
  }

  const attachmentIds = parseReviewBriefAttachmentIds(raw.attachmentIds);

  let changeSummary = "";
  if (raw.changeSummary !== undefined && raw.changeSummary !== null) {
    if (typeof raw.changeSummary !== "string" || raw.changeSummary.trim().length > 400) {
      throw httpError(400, "bad_field", "field.too_long", { label: "changeSummary" });
    }
    changeSummary = maybeRedact(raw.changeSummary.trim(), redact, knownSecrets);
  }

  const addressedAnnotationIds: string[] = [];
  if (raw.addressedAnnotationIds !== undefined && raw.addressedAnnotationIds !== null) {
    if (!Array.isArray(raw.addressedAnnotationIds) || raw.addressedAnnotationIds.length > REVIEW_BRIEF_MAX_ADDRESSED_IDS) {
      throw httpError(400, "bad_field", "review_brief.bad_addressed_annotation");
    }
    const seen = new Set<string>();
    for (const item of raw.addressedAnnotationIds) {
      if (typeof item !== "string" || !item.trim() || item.trim().length > 80) {
        throw httpError(400, "bad_field", "review_brief.bad_addressed_annotation");
      }
      const normalized = item.trim();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        addressedAnnotationIds.push(normalized);
      }
    }
  }

  const serializedBytes = Buffer.byteLength(
    JSON.stringify({ title, bottomLine, sections, decisions, attachmentIds, changeSummary }),
    "utf8",
  );
  if (serializedBytes > REVIEW_BRIEF_MAX_BYTES) {
    throw httpError(400, "brief_too_large", "review_brief.too_large");
  }

  return {
    kind,
    title,
    bottomLine,
    approvalEffect,
    sections,
    decisions,
    attachmentIds,
    changeSummary,
    addressedAnnotationIds,
  };
}

export type ParsedDecideEnvelope = {
  action: ReviewBriefAction;
  expectedRev: number;
  expectedStatus: ReviewBriefStatus;
  expectedStageId: string | null;
  expectedRunId: string | null;
  idempotencyKey: string | null;
};

export function parseDecideEnvelope(raw: Record<string, unknown>): ParsedDecideEnvelope {
  if (typeof raw.action !== "string" || !isReviewBriefAction(raw.action)) {
    throw httpError(400, "bad_field", "review_brief.bad_action");
  }
  const action = raw.action;

  if (typeof raw.expectedRev !== "number" || !Number.isSafeInteger(raw.expectedRev) || raw.expectedRev < 1) {
    throw httpError(400, "bad_field", "review_brief.bad_expected_fields");
  }
  const expectedRev = raw.expectedRev;

  if (typeof raw.expectedStatus !== "string" || !isReviewBriefStatus(raw.expectedStatus)) {
    throw httpError(400, "bad_field", "review_brief.bad_expected_fields");
  }
  const expectedStatus = raw.expectedStatus;

  if (raw.expectedStageId !== null && (typeof raw.expectedStageId !== "string" || !raw.expectedStageId.trim())) {
    throw httpError(400, "bad_field", "review_brief.bad_expected_fields");
  }
  const expectedStageId = raw.expectedStageId === null ? null : raw.expectedStageId.trim();

  if (raw.expectedRunId !== null && (typeof raw.expectedRunId !== "string" || !raw.expectedRunId.trim())) {
    throw httpError(400, "bad_field", "review_brief.bad_expected_fields");
  }
  const expectedRunId = raw.expectedRunId === null ? null : raw.expectedRunId.trim();

  let idempotencyKey: string | null = null;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null && raw.idempotencyKey !== "") {
    if (typeof raw.idempotencyKey !== "string") {
      throw httpError(400, "bad_field", "review_brief.bad_idempotency_key");
    }
    const trimmed = raw.idempotencyKey.trim();
    if (trimmed.length < 1 || trimmed.length > 120 || /\s/.test(trimmed)) {
      throw httpError(400, "bad_field", "review_brief.bad_idempotency_key");
    }
    idempotencyKey = trimmed;
  }

  return { action, expectedRev, expectedStatus, expectedStageId, expectedRunId, idempotencyKey };
}

export function normalizeDecidePayload(
  raw: Record<string, unknown>,
  revision: { sections: ReviewBriefSectionDto[]; decisions: ReviewBriefDecisionDto[] },
  options: { redact: boolean; knownSecrets: readonly string[] },
): NormalizedDecidePayload {
  const { redact, knownSecrets } = options;
  const { action, expectedRev, expectedStatus, expectedStageId, expectedRunId, idempotencyKey } = parseDecideEnvelope(raw);

  let note = "";
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== "string" || raw.note.trim().length > 4000) {
      throw httpError(400, "bad_field", "review_brief.bad_note");
    }
    note = raw.note.trim();
  }

  const decisionsById = new Map(revision.decisions.map((decision) => [decision.id, decision]));
  const choices: NormalizedChoiceInput[] = [];
  if (raw.choices !== undefined && raw.choices !== null) {
    if (!Array.isArray(raw.choices)) throw httpError(400, "bad_field", "review_brief.bad_choice");
    const seen = new Set<string>();
    for (const entry of raw.choices) {
      if (!isRecord(entry) || typeof entry.decisionId !== "string" || typeof entry.optionId !== "string") {
        throw httpError(400, "bad_field", "review_brief.bad_choice");
      }
      const decisionId = entry.decisionId.trim();
      const optionId = entry.optionId.trim();
      const decision = decisionsById.get(decisionId);
      if (!decision || seen.has(decisionId) || !decision.options.some((opt) => opt.id === optionId)) {
        throw httpError(400, "bad_field", "review_brief.bad_choice");
      }
      seen.add(decisionId);
      let choiceNote = "";
      if (entry.note !== undefined && entry.note !== null) {
        if (typeof entry.note !== "string" || entry.note.trim().length > 1000) {
          throw httpError(400, "bad_field", "review_brief.bad_choice_note");
        }
        choiceNote = entry.note.trim();
      }
      choices.push({ decisionId, optionId, note: choiceNote });
    }
  }

  const sectionsById = new Map(revision.sections.map((section) => [section.id, section]));
  const annotations: NormalizedAnnotationInput[] = [];
  if (raw.annotations !== undefined && raw.annotations !== null) {
    if (!Array.isArray(raw.annotations)) throw httpError(400, "bad_field", "review_brief.bad_annotation");
    if (raw.annotations.length > REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP) {
      throw httpError(400, "bad_field", "review_brief.annotations_too_many");
    }
    for (const entry of raw.annotations) {
      if (!isRecord(entry) || typeof entry.anchorType !== "string" || !isReviewBriefAnnotationAnchor(entry.anchorType)) {
        throw httpError(400, "bad_field", "review_brief.bad_annotation");
      }
      const anchorType = entry.anchorType;
      const body = trimBounded(entry.body, 1, 4000, "review_brief.bad_annotation");
      let sectionId: string | null = null;
      let sectionHeading = "";
      let quote = "";
      if (anchorType === "section") {
        if (typeof entry.sectionId !== "string" || !entry.sectionId.trim()) {
          throw httpError(400, "bad_field", "review_brief.bad_annotation");
        }
        const section = sectionsById.get(entry.sectionId.trim());
        if (!section) throw httpError(400, "bad_field", "review_brief.bad_annotation");
        if (entry.quote !== undefined && entry.quote !== null && typeof entry.quote === "string" && entry.quote.trim() !== "") {
          throw httpError(400, "bad_field", "review_brief.bad_annotation");
        }
        sectionId = section.id;
        sectionHeading = section.heading;
      } else {
        quote = trimBounded(entry.quote, 1, 600, "review_brief.bad_annotation");
        if (entry.sectionId !== undefined && entry.sectionId !== null && entry.sectionId !== "") {
          if (typeof entry.sectionId !== "string") throw httpError(400, "bad_field", "review_brief.bad_annotation");
          const section = sectionsById.get(entry.sectionId.trim());
          if (!section) throw httpError(400, "bad_field", "review_brief.bad_annotation");
          sectionId = section.id;
          sectionHeading = section.heading;
        }
      }
      annotations.push({ anchorType, sectionId, sectionHeading, quote, body });
    }
  }

  if (action === "approve" && annotations.length > 0) {
    throw httpError(400, "bad_field", "review_brief.approve_no_annotations");
  }
  if (action === "ask" && choices.length > 0) {
    throw httpError(400, "bad_field", "review_brief.ask_no_choices");
  }
  if (action === "ask" && annotations.length + (note.length > 0 ? 1 : 0) > REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP) {
    throw httpError(400, "bad_field", "review_brief.annotations_too_many");
  }

  function redactFields(secrets: readonly string[]) {
    return {
      note: redactSensitiveText(note, secrets),
      choices: choices.map((item) => ({ ...item, note: redactSensitiveText(item.note, secrets) })),
      annotations: annotations.map((item) => ({ ...item, quote: redactSensitiveText(item.quote, secrets), body: redactSensitiveText(item.body, secrets) })),
    };
  }
  const normalized = redact ? redactFields(knownSecrets) : { note, choices, annotations };
  // The 18afa8c9 hash sorted two copies of the same snapshot before replacing any text.
  // Repeat entries only for this persisted hash format, never for the stored fields or read redactor.
  const canonical = redact && idempotencyKey && knownSecrets.length ? redactFields([...knownSecrets, ...knownSecrets]) : normalized;
  const bytes = (fields: typeof normalized) => Buffer.byteLength(
    JSON.stringify({ annotations: fields.annotations, note: fields.note, choiceNotes: fields.choices.map((item) => item.note) }),
  );
  const batchBytes = bytes(normalized);
  if (batchBytes > REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES
    && (canonical === normalized || bytes(canonical) > REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES)) {
    throw httpError(400, "bad_field", "review_brief.annotations_too_large");
  }

  let targetStageId: string | null = null;
  if (raw.targetStageId !== undefined && raw.targetStageId !== null && raw.targetStageId !== "") {
    if (typeof raw.targetStageId !== "string" || !raw.targetStageId.trim()) {
      throw httpError(400, "bad_field", "review_brief.reject_target_invalid");
    }
    targetStageId = raw.targetStageId.trim();
  }

  let notifyCurrentRun = true;
  if (raw.notifyCurrentRun !== undefined) {
    if (typeof raw.notifyCurrentRun !== "boolean") {
      throw httpError(400, "bad_field", "review_brief.bad_expected_fields");
    }
    notifyCurrentRun = raw.notifyCurrentRun;
  }

  const payloadHash = createHash("sha256")
    .update(JSON.stringify({
      action,
      expectedStageId,
      expectedRunId,
      expectedRev,
      expectedStatus,
      choices: [...canonical.choices].sort((a, b) => a.decisionId.localeCompare(b.decisionId)),
      annotations: canonical.annotations,
      note: canonical.note,
      targetStageId,
      notifyCurrentRun,
    }))
    .digest("hex");

  return {
    action,
    expectedStageId,
    expectedRunId,
    expectedRev,
    expectedStatus,
    idempotencyKey,
    ...normalized,
    targetStageId,
    notifyCurrentRun,
    payloadHash,
    batchBytes,
  };
}

export function parseSectionsJson(raw: string): ReviewBriefSectionDto[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as ReviewBriefSectionDto[] : [];
  } catch {
    return [];
  }
}

export function parseDecisionsJson(raw: string): ReviewBriefDecisionDto[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as ReviewBriefDecisionDto[] : [];
  } catch {
    return [];
  }
}

export function parseAddressedIdsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function presentBriefAnnotation(row: ReviewBriefAnnotationRow): ReviewBriefAnnotationDto {
  return {
    id: row.id,
    briefId: row.brief_id,
    taskId: row.task_id,
    shortId: row.short_id,
    rev: row.rev,
    anchorType: row.anchor_type,
    sectionId: row.section_id,
    sectionHeading: row.section_heading,
    quote: row.quote,
    body: row.body,
    status: row.status,
    submittedMode: row.submitted_mode,
    submittedCommentId: row.submitted_comment_id,
    addressedInRev: row.addressed_in_rev,
    addressedAt: row.addressed_at,
    addressedBy: row.addressed_by,
    actorType: row.actor_type,
    actorName: row.actor_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentBriefChoice(row: ReviewBriefDecisionRow): ReviewBriefDecisionChoiceDto {
  return {
    decisionId: row.decision_id,
    optionId: row.option_id,
    note: row.note,
    chosenBy: row.chosen_by,
    actorType: row.actor_type,
    updatedAt: row.updated_at,
  };
}

export function presentBriefRevision(
  row: ReviewBriefRevisionRow,
  choices: ReviewBriefDecisionRow[],
  attachmentIds: string[],
  attachments: ReviewBriefAttachmentDto[],
): ReviewBriefRevisionDto {
  return {
    briefId: row.brief_id,
    rev: row.rev,
    stageRunId: row.stage_run_id,
    approvalEffect: row.approval_effect,
    title: row.title,
    bottomLine: row.bottom_line,
    sections: parseSectionsJson(row.sections_json),
    decisions: parseDecisionsJson(row.decisions_json),
    attachmentIds,
    attachments,
    changeSummary: row.change_summary,
    addressedAnnotationIds: parseAddressedIdsJson(row.addressed_annotation_ids_json),
    outcome: row.outcome,
    outcomeBy: row.outcome_by,
    outcomeAt: row.outcome_at,
    outcomeNote: row.outcome_note,
    outcomeCommentId: row.outcome_comment_id,
    actorType: row.actor_type,
    actorName: row.actor_name,
    createdAt: row.created_at,
    choices: choices.map(presentBriefChoice),
  };
}

function stageMeta(store: FolioStore, stageId: string | null): { stageName: string | null; stagePosition: number | null } {
  if (!stageId) return { stageName: null, stagePosition: null };
  const stage: TaskStageRow | null = store.workflow.getTaskStage(stageId);
  return stage ? { stageName: stage.name, stagePosition: stage.position } : { stageName: null, stagePosition: null };
}

export type BriefSummaryPrefetch = {
  latest: Pick<ReviewBriefRevisionRow, "title" | "bottom_line" | "decisions_json" | "attachment_ids_json"> | null;
  counts: { open: number; total: number };
  stageMeta: { stageName: string | null; stagePosition: number | null };
};

export function presentBriefSummary(
  store: FolioStore,
  row: ReviewBriefRow,
  prefetched?: BriefSummaryPrefetch,
): ReviewBriefSummaryDto {
  const latest = prefetched ? prefetched.latest : store.reviewBriefs.getRevision(row.id, row.latest_rev);
  const counts = prefetched ? prefetched.counts : store.reviewBriefs.countAnnotations(row.id);
  const { stageName, stagePosition } = prefetched ? prefetched.stageMeta : stageMeta(store, row.task_stage_id);
  const decisions = latest ? parseDecisionsJson(latest.decisions_json) : [];
  const attachmentCount = latest ? parseReviewBriefAttachmentIdsJson(latest.attachment_ids_json).length : 0;
  return {
    id: row.id,
    taskId: row.task_id,
    taskStageId: row.task_stage_id,
    stageName,
    stagePosition,
    kind: row.kind,
    latestRev: row.latest_rev,
    status: row.status,
    activeRunId: row.active_run_id,
    approvalEffect: row.approval_effect,
    title: latest?.title ?? "",
    bottomLine: latest?.bottom_line ?? "",
    decisionCount: decisions.length,
    openAnnotationCount: counts.open,
    totalAnnotationCount: counts.total,
    attachmentCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentBriefDetail(
  store: FolioStore,
  row: ReviewBriefRow,
  requestedRev?: number,
  annotationFilter: "all" | "open" | "addressed" = "all",
): ReviewBriefDetailDto {
  const rev = requestedRev ?? row.latest_rev;
  const revisionRow = store.reviewBriefs.getRevision(row.id, rev);
  if (!revisionRow) throw httpError(404, "not_found", "review_brief.revision_not_found");
  const revisions = store.reviewBriefs.listRevisions(row.id);
  const choices = store.reviewBriefs.listDecisions(row.id, rev);
  const annotations = store.reviewBriefs.listAnnotations(row.id, annotationFilter);
  const attachmentIds = parseReviewBriefAttachmentIdsJson(revisionRow.attachment_ids_json);
  const attachments = resolveReviewBriefAttachments(store, row.task_id, attachmentIds);
  const summary = presentBriefSummary(store, row);
  return {
    ...summary,
    rev,
    revision: presentBriefRevision(revisionRow, choices, attachmentIds, attachments),
    revisions: revisions.map((item) => ({
      rev: item.rev,
      stageRunId: item.stage_run_id,
      approvalEffect: item.approval_effect,
      changeSummary: item.change_summary,
      outcome: item.outcome,
      outcomeBy: item.outcome_by,
      outcomeAt: item.outcome_at,
      actorType: item.actor_type,
      actorName: item.actor_name,
      createdAt: item.created_at,
      attachmentCount: parseReviewBriefAttachmentIdsJson(item.attachment_ids_json).length,
    })),
    annotations: annotations.map(presentBriefAnnotation),
  };
}

export function buildStageContextReviewBrief(
  store: FolioStore,
  taskId: string,
  stageId: string | null,
  redactor: ReadRedactor,
): StageContextReviewBriefDto | null {
  const brief = (stageId ? store.reviewBriefs.getReusableStageBrief(taskId, stageId) : null)
    ?? store.reviewBriefs.getBlockingBriefForTask(taskId)
    ?? null;
  if (!brief) return null;
  const latest = store.reviewBriefs.getRevision(brief.id, brief.latest_rev);
  if (!latest) return null;
  const decisions = parseDecisionsJson(latest.decisions_json);
  const openAnnotations = store.reviewBriefs.listAnnotations(brief.id, "open");
  return {
    id: brief.id,
    taskStageId: brief.task_stage_id,
    latestRev: brief.latest_rev,
    kind: brief.kind,
    status: brief.status,
    approvalEffect: brief.approval_effect,
    bottomLine: truncateText(redactor.text(latest.bottom_line), 200),
    decisionCount: decisions.length,
    openAnnotationCount: openAnnotations.length,
    openAnnotationRefs: openAnnotations.slice(0, 15).map((item) => item.short_id),
    attachmentCount: parseReviewBriefAttachmentIdsJson(latest.attachment_ids_json).length,
  };
}
