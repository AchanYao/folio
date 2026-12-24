import type Database from "better-sqlite3";
import { applyBaseSchema } from "./001-base-schema.js";
import { ensureConnectionColumns, ensureWorkflowColumns } from "./002-connection-and-workflow-columns.js";
import {
  archiveOpenBlockers,
  backfillLegacyModelCandidates,
  dropAllowAgentRejectColumn,
  ensureCommentAndTaskStatusMigrations,
  migrateClientTokens,
  migrateRejectBudget,
  migrateSchedulingPolicy,
} from "./003-comments-tasks-and-legacy-migrations.js";
import {
  convergeOpenStageRuns,
  ensurePostRebuildStageRunIndexes,
  rebuildLegacyStageChecks,
} from "./004-post-tx-stage-rebuild-and-converge.js";
import { ensureExternalEventSummary } from "./005-external-event-summary.js";
import { ensureOutageDeliveryBlockedColumn } from "./006-outage-delivery-blocked.js";
import { ensureRuntimeInterruptedColumns } from "./007-runtime-interrupted-recovery.js";
import { ensureTaskDispatchColumns } from "./008-task-dispatch.js";
import { ensureCommentSemantics } from "./009-comment-semantics.js";
import { ensureStageContextDedupColumns } from "./010-stage-context-dedup.js";
import { ensureProjectDirectRunColumns } from "./011-project-direct-run.js";
import { ensureConnectionSystemPromptColumn } from "./012-connection-system-prompt.js";
import { ensurePaseoWorkspaceLabelStateTable } from "./013-paseo-workspace-labels.js";
import { ensureOutboundWebhookTables } from "./014-outbound-webhooks.js";
import { ensureTemplateAndProjectVersionColumns } from "./015-template-project-version.js";
import { ensureTaskTypes } from "./016-task-types.js";
import { ensureCommentMediaAnnotationsAndRefs } from "./017-comment-media-annotations-refs.js";
import { ensureInsightsReadIndexes, ensureProjectArchiveColumn } from "./018-project-archive-and-insights-indexes.js";
import { ensureRoles } from "./019-roles.js";
import { ensureReviewBriefTables } from "./020-review-briefs.js";
import { ensurePaseoWorkspaceLabelDynamicSlotsAndTitleState } from "./021-paseo-workspace-labels-rules-and-titles.js";

export function runMigrations(db: Database.Database, options: { schedulingSettingKey: string }): void {
  const apply = db.transaction(() => {
    applyBaseSchema(db);
    ensureConnectionColumns(db);
    ensureWorkflowColumns(db);
    ensureCommentAndTaskStatusMigrations(db);
    migrateClientTokens(db);
    backfillLegacyModelCandidates(db);
    archiveOpenBlockers(db);
    dropAllowAgentRejectColumn(db);
    migrateRejectBudget(db);
    migrateSchedulingPolicy(db, options.schedulingSettingKey);
    ensureExternalEventSummary(db);
    ensureOutageDeliveryBlockedColumn(db);
    ensureRuntimeInterruptedColumns(db);
    ensureTaskDispatchColumns(db);
    ensureCommentSemantics(db);
    ensureStageContextDedupColumns(db);
    ensureProjectDirectRunColumns(db);
    ensureConnectionSystemPromptColumn(db);
    ensurePaseoWorkspaceLabelStateTable(db);
    ensureOutboundWebhookTables(db);
    ensureTemplateAndProjectVersionColumns(db);
    ensureTaskTypes(db);
    ensureCommentMediaAnnotationsAndRefs(db);
    ensureProjectArchiveColumn(db);
    ensureRoles(db);
    ensureReviewBriefTables(db);
    ensurePaseoWorkspaceLabelDynamicSlotsAndTitleState(db);
  });
  apply();
  // foreign_keys cannot change inside a transaction, so the stage rebuild stays outside.
  rebuildLegacyStageChecks(db);
  ensurePostRebuildStageRunIndexes(db);
  ensureInsightsReadIndexes(db);
  convergeOpenStageRuns(db);
}
