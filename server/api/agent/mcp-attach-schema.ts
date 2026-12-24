type JsonField = {
  type: string | string[];
  description: string;
  enum?: string[];
  items?: JsonField;
  properties?: Record<string, JsonField>;
  required?: string[];
};

const ATTACH_MODE_FIELD: JsonField = {
  type: "string",
  enum: ["adopt", "deliver"],
  description: "Binding mode: adopt (default) binds the session into the stage as running or awaiting_delivery without sending prompts; deliver binds and immediately delivers the stage in the same transaction.",
};

export const CREATE_TASK_ATTACH_SESSION_FIELD: JsonField = {
  type: "object",
  description: "Atomically bind an existing Paseo session to a workflow template stage while creating the task. Implies immediate start (incompatible with autoStart: false, stages, stagePatches, and stageId). On any validation or live-check failure, no task is created.",
  properties: {
    agentId: { type: "string", description: "Existing Paseo session (agent) ID to attach (required)." },
    connectionId: { type: "string", description: "Folio host connection ID. Optional when serverId or the stage/project default host resolves uniquely." },
    serverId: { type: "string", description: "Paseo host server ID. Used to resolve the Folio connection or cross-check connectionId." },
    workspaceId: { type: "string", description: "Expected Paseo workspace ID for safety verification against the live session." },
    templateStageId: { type: "string", description: "Target agent stage ID in the workflow template. Earlier stages are marked skipped; defaults to the first stage." },
    mode: ATTACH_MODE_FIELD,
    summary: { type: "string", description: "Stage delivery summary (0 to 20000 characters). Allowed only when mode is deliver." },
    nextAction: { type: "string", description: "Next action guidance (0 to 500 characters)." },
    sendPrompt: { type: "boolean", description: "Must be omitted or false. Sending prompts on attach is rejected with 400 send_prompt_unsupported." },
  },
  required: ["agentId"],
};

export const ATTACH_SESSION_TOOL = {
  description: "Attach an existing Paseo session to a target agent stage of a task without creating a new agent or sending prompts. Admin only. Earlier pending stages before the target are marked skipped; mode=deliver binds and immediately delivers the stage.",
  inputSchema: {
    type: "object" as const,
    properties: {
      taskId: { type: "string", description: "Task ID" },
      agentId: { type: "string", description: "Existing Paseo session (agent) ID to attach" },
      connectionId: { type: "string", description: "Folio host connection ID. Optional when serverId or the stage/project default host resolves uniquely." },
      serverId: { type: "string", description: "Paseo host server ID. Used to resolve the Folio connection or cross-check connectionId." },
      workspaceId: { type: "string", description: "Expected Paseo workspace ID for safety verification against the live session." },
      stageId: { type: "string", description: "Target pending agent stage ID on a task that already has workflow stages. Mutually exclusive with templateStageId." },
      templateId: { type: ["string", "null"], description: "Workflow template ID when attaching to an unbound idle task. Defaults to the task preference or project default template." },
      templateStageId: { type: "string", description: "Target agent stage ID in the template when attaching to an unbound idle task. Mutually exclusive with stageId." },
      mode: ATTACH_MODE_FIELD,
      summary: { type: "string", description: "Stage delivery summary (0 to 20000 characters). Allowed only when mode is deliver." },
      nextAction: { type: "string", description: "Next action guidance (0 to 500 characters)." },
      sendPrompt: { type: "boolean", description: "Must be omitted or false. Sending prompts on attach is rejected with 400 send_prompt_unsupported." },
      worktreeEnabled: { type: ["boolean", "null"], description: "Override worktree isolation when attaching to an idle task; null follows the project default." },
      worktreeBase: { type: ["string", "null"], description: "Override worktree base ref when attaching to an idle task; null or empty string follows the project base." },
    },
    required: ["taskId", "agentId"],
  },
};
