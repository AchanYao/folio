import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { HOST_WEIGHTS, MAX_STAGE_RESOURCE_CLAIMS, POOL_CAPACITY_MAX } from "@shared/resource-pools.js";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt.js";

const MODEL_CANDIDATE_FIELDS = {
  provider: { type: "string", minLength: 1, maxLength: 200, description: "Required provider/model identifier; both sides of the first slash must be non-empty." },
  modeId: { type: ["string", "null"], maxLength: 2000, description: "Optional mode ID; omit or pass null or an empty string for no override." },
  thinkingOptionId: { type: ["string", "null"], maxLength: 2000, description: "Optional thinking option ID; omit or pass null or an empty string for no override." },
  fast: { type: "boolean", description: "Optional Fast override: true enables, false disables, omission inherits the host default." },
};

const STAGE_PATCH_FIELDS = {
  name: { type: "string", minLength: 1, maxLength: 80, description: "Stage name; must not be blank. Required on insert, optional on update." },
  promptTemplate: { type: "string", maxLength: STAGE_PROMPT_MAX_LENGTH, description: `Local stage instructions. An empty string clears the local text. The combined shared and local prompt must fit within ${STAGE_PROMPT_MAX_LENGTH} UTF-16 code units.` },
  autoAdvance: { type: "boolean", description: "Advance after delivery. Defaults to true on insert; delay stages always auto-advance. Stage tokens cannot change an existing false to true." },
  defaultRejectPosition: { type: ["integer", "null"], minimum: 0, maximum: 100, description: "Zero-based position in the final stage order; must be earlier than this stage. Null clears the default send-back target. If omitted, the existing target follows its stage ID and is cleared if that stage is removed or no longer earlier." },

  provider: { type: ["string", "null"], maxLength: 200, description: "Agent only. Single provider/model when modelCandidates is absent or empty. Supply provider when changing the single model's modeId or thinkingOptionId; if omitted, null, or empty with no non-empty candidate list, the model selection is cleared, subject to environment validation." },
  modeId: { ...MODEL_CANDIDATE_FIELDS.modeId, description: "Agent only. Mode ID for the single provider; ignored when modelCandidates is non-empty. Omit or pass null or an empty string for no override." },
  thinkingOptionId: { ...MODEL_CANDIDATE_FIELDS.thinkingOptionId, description: "Agent only. Thinking option ID for the single provider; ignored when modelCandidates is non-empty. Omit or pass null or an empty string for no override." },
  modelCandidates: {
    type: "array", maxItems: 16,
    description: "Agent only. Replace the ordered candidate list; the first candidate sets the primary model. Distinct provider/modeId/thinkingOptionId tuples are required. A non-empty list takes precedence over the single-model fields; an empty list falls back to provider or clears the selection if none is supplied. Omit all four model keys to keep the existing selection.",
    items: { type: "object", description: "Model candidate", properties: MODEL_CANDIDATE_FIELDS, required: ["provider"] },
  },
  timeoutSeconds: { type: ["integer", "null"], minimum: 0, description: "Agent only. Non-negative timeout threshold in seconds; null clears the threshold." },
  timeoutEscalation: { type: ["string", "null"], enum: ["inbox", "inbox_and_notify", null], description: "Agent only. Timeout escalation mode; null clears the override." },
  allowAgentEditTask: { type: "boolean", description: "Agent only. Allow editing the task text; defaults to false on insert." },
  allowAgentEditFutureStages: { type: "boolean", description: "Agent only. Allow adjusting later stages; defaults to false on insert. Stage tokens cannot set true." },
  allowAgentSubmitSetupProposal: { type: "boolean", description: "Agent only. Allow submitting a setup proposal; defaults to false on insert. Stage tokens cannot set true; client changes are subject to setup-history permissions." },
  allowAgentDispatch: { type: "boolean", description: "Agent only. Allow task dispatch; defaults to false on insert. Stage tokens cannot set true; client changes are subject to dispatch permissions." },
  connectionId: { type: ["string", "null"], maxLength: 80, description: "Agent only. Paseo host connection ID; null or an empty string clears the override and uses the project default." },
  cwd: { type: ["string", "null"], maxLength: 2000, description: "Agent only. Working directory; null or an empty string clears the override and uses the project default." },
  isolateWorkspace: { type: "boolean", description: "Agent only. Declare a worktree host when worktree isolation is enabled; at most one per connection and directory. Cannot break existing worktree reuse." },
  roleId: { type: ["string", "null"], description: "Agent only. Existing global role ID; omit on update to keep the role, or pass null or blank to unbind it." },
  sharedPromptId: { type: ["string", "null"], description: "Agent only. A client can pass an existing shared prompt ID to snapshot its current version. Omit on update to keep the snapshot, or pass null or blank to unbind it. Stage tokens must omit this key." },
  hostWeight: { type: ["integer", "null"], enum: [...HOST_WEIGHTS, null], description: "Agent only. Host capacity weight; null restores the default. Changing effective resources requires config:write and is prohibited for stage tokens. Current-stage resources may already be frozen." },
  resourceClaims: {
    type: ["array", "null"], maxItems: MAX_STAGE_RESOURCE_CLAIMS,
    description: "Agent only. Replace claims on global or per_project pools; use each pool at most once. Null or an empty list clears claims. Changing effective resources requires config:write and is prohibited for stage tokens. Current-stage resources may already be frozen.",
    items: { type: "object", description: "Resource pool claim", required: ["poolId", "cost"], properties: {
      poolId: { type: "string", minLength: 1, description: "Existing global or per_project pool ID; must not be blank." },
      cost: { type: "integer", minimum: 1, maximum: POOL_CAPACITY_MAX, description: "Positive capacity cost, at most the pool's effective capacity for this task." },
    } },
  },

  delaySeconds: { type: ["integer", "null"], minimum: 1, maximum: 365 * 86400, description: "Delay only. Relative wait of 1 second to 365 days; null clears this wait rule." },
  waitUntil: { type: ["string", "null"], maxLength: 80, description: "Delay only. Fixed ISO-8601 instant with a timezone offset or Z; null or an empty string clears this wait rule." },
  waitUntilTime: { type: ["string", "null"], maxLength: 8, description: "Delay only. Daily local time in HH:mm; null or an empty string clears this wait rule." },
  waitTimezone: { type: ["string", "null"], maxLength: 80, description: "Delay only. IANA timezone; allowed only with waitUntilTime. Null or an empty string clears the override and uses the Asia/Shanghai default for daily waits." },
};

const STAGE_FIELD_RULES = "name, promptTemplate, autoAdvance and defaultRejectPosition apply to all kinds. Use only these common fields for human_only; agent and delay fields are marked below. A delay needs exactly one of delaySeconds, waitUntil or waitUntilTime after the patch; clear the old rule and any incompatible timezone when switching. Changing a current delay does not retime its existing run.";

export const WORKFLOW_PATCH_OPS_FIELD = {
  type: "array", minItems: 1, maxItems: 60,
  description: "1 to 60 patch operations applied in order as one atomic batch. The keys to send depend on op. Preserve at least one stage, at least one pending stage after a delivered pause, protected stage order and worktree compatibility. For a stage token, IDs targeted by update, remove or reorder must already be eligible future stages before the patch.",
  items: {
    type: "object", description: "One workflow patch operation. Use only the keys for the selected op.", required: ["op"],
    properties: {
      op: {
        type: "string", enum: ["update_stage", "insert_stage", "remove_stage", "reorder_stages", "update_policy"],
        description: "update_stage: requires stageId and fields. insert_stage: requires at and stage; id and sourceStageId are optional at this level. remove_stage: requires stageId. reorder_stages: requires stageIds. update_policy: client only; pass any policy fields directly beside op, or omit all to leave policy unchanged.",
      },
      stageId: { type: "string", minLength: 1, maxLength: 80, description: "Required for update_stage and remove_stage. Use the task stage ID, not a template stage ID. Historical delivered or skipped stages cannot be updated or removed. Removal also protects current stages (including delivered pauses), downstream unlock stages and required human gates. Stage tokens can remove only eligible future non-human_only stages." },
      fields: { type: "object", additionalProperties: false, properties: STAGE_PATCH_FIELDS, description: `Required for update_stage. Patch these fields in place; see model fields and defaultRejectPosition for how omitted values are handled. Do not include kind or id. An authorized client may edit safe fields on a current stage without hot-changing a running session; a stage token can edit only eligible later stages. ${STAGE_FIELD_RULES}` },
      at: { type: "integer", minimum: 0, maximum: 30, description: "Required for insert_stage. Zero-based position in the whole active stage list at this step, after earlier operations. Insert from the first future position through the current list length, inclusive; if there are no future stages, only append. The index must also be within 0 to 30." },
      stage: {
        type: "object", additionalProperties: false, required: ["name", "kind"],
        description: `Required for insert_stage. Provide name and kind; the other fields are optional subject to the stage kind. A new agent stage must resolve a model, a host connection and a working directory (project defaults or compatible worktree reuse may supply the latter two). ${STAGE_FIELD_RULES}`,
        properties: { ...STAGE_PATCH_FIELDS, kind: { type: "string", enum: ["agent", "human_only", "delay"], description: "Required kind for a new stage." } },
      },
      id: { type: "string", minLength: 1, maxLength: 80, description: "Optional new task stage ID for insert_stage, beside stage. Omit to generate one. Must not collide with an existing stage or a stage removed in the same patch." },
      sourceStageId: { type: ["string", "null"], maxLength: 80, description: "Optional source stage ID for insert_stage provenance, beside stage. Omit, pass null or an empty string for no source. Does not copy the source stage configuration." },
      stageIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 80, description: "Future task stage ID" }, description: "Required for reorder_stages. List every future stage ID exactly once, in the desired order at this step, not the whole workflow or a subset. Delivered and current stages keep their positions." },
      maxRejects: { type: "integer", minimum: 1, maximum: 20, description: "Optional update_policy field. Automatic send-back threshold; does not reset the existing count." },
      rejectLimitPrompt: { type: ["string", "null"], maxLength: MAX_REJECT_LIMIT_PROMPT, description: "Optional update_policy field. Send-back limit guidance; an empty string or null clears it." },
      archiveAgentOnStageDeliver: { type: "boolean", description: "Optional update_policy field. Archive eligible agents on stage delivery." },
      archiveWorkspaceOnWorkflowComplete: { type: "boolean", description: "Optional update_policy field. Archive eligible workspaces when the workflow completes." },
      reuseStageAgent: { type: "boolean", description: "Optional update_policy field. Allow agent reuse on a later run of the same stage." },
    },
  },
};
