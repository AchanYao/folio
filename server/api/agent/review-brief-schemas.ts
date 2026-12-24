import { REVIEW_BRIEF_APPROVAL_EFFECTS, REVIEW_BRIEF_KINDS } from "@shared/vocab.js";

type PropertySchema = {
  type: string | string[];
  description: string;
  enum?: string[];
  items?: PropertySchema;
  properties?: Record<string, PropertySchema>;
  required?: string[];
};

type ToolDef = {
  description: string;
  optionalTaskId?: boolean;
  inputSchema: { type: "object"; properties: Record<string, PropertySchema>; required?: string[] };
};

const field = (type: string | string[], description: string, extra: Partial<PropertySchema> = {}): PropertySchema => ({
  type,
  description,
  ...extra,
});

const SECTIONS_SCHEMA: PropertySchema = field("array", "1 to 20 structured sections with stable IDs and Markdown bodies", {
  items: {
    type: "object",
    description: "Structured brief section",
    properties: {
      id: field("string", "Optional stable section ID matching /^[a-zA-Z0-9_-]{1,40}$/; auto-assigned s1.. when omitted"),
      heading: field("string", "Section heading, 1 to 200 characters"),
      body: field("string", "Section Markdown body, 1 to 20000 characters"),
      summary: field("string", "Optional one-line section summary, up to 300 characters"),
      collapsedByDefault: field("boolean", "Whether this section starts collapsed in the UI"),
    },
    required: ["heading", "body"],
  },
});

const DECISIONS_SCHEMA: PropertySchema = field("array", "Optional 0 to 10 structured decision items requiring human selection", {
  items: {
    type: "object",
    description: "Structured decision item",
    properties: {
      id: field("string", "Optional stable decision ID matching /^[a-zA-Z0-9_-]{1,40}$/; auto-assigned d1.. when omitted"),
      prompt: field("string", "Decision question prompt, 1 to 400 characters"),
      context: field("string", "Optional decision background context, up to 1000 characters"),
      options: field("array", "2 to 8 selectable options", {
        items: {
          type: "object",
          description: "Decision option",
          properties: {
            id: field("string", "Optional stable option ID matching /^[a-zA-Z0-9_-]{1,40}$/; auto-assigned o1.. when omitted"),
            label: field("string", "Option label, 1 to 160 characters"),
            description: field("string", "Optional option description, up to 800 characters"),
            recommended: field("boolean", "Whether this option is recommended"),
            pros: field("array", "Up to 8 advantages, each 1 to 300 characters", { items: field("string", "Advantage") }),
            cons: field("array", "Up to 8 trade-offs or drawbacks, each 1 to 300 characters", { items: field("string", "Trade-off") }),
          },
          required: ["label"],
        },
      }),
    },
    required: ["prompt", "options"],
  },
});

const ATTACHMENT_IDS_SCHEMA: PropertySchema = field("array", "Optional up to 20 attachment IDs belonging to this task, pinned to this revision in order (deduplicated). Omitting sets an empty list without inheriting prior revisions.", {
  items: field("string", "Task attachment ID (1 to 120 characters)"),
});

export const INFORMATIONAL_DELIVERY_BRIEF_SCHEMA: PropertySchema = {
  type: "object",
  description: "Optional informational-only delivery brief with no pending decisions or approvalEffect. Use submit_review_brief when human approval or decisions are required.",
  properties: {
    kind: field("string", "Brief kind: decision, plan, review, handoff, or retro. Defaults to decision.", {
      enum: [...REVIEW_BRIEF_KINDS],
    }),
    title: field("string", "Optional brief title, 1 to 200 characters; defaults to the task title"),
    bottomLine: field("string", "One-sentence bottom-line summary, 1 to 400 characters"),
    sections: SECTIONS_SCHEMA,
    attachmentIds: ATTACHMENT_IDS_SCHEMA,
    changeSummary: field("string", "Optional revision summary, up to 400 characters"),
    addressedAnnotationIds: field("array", "Optional open annotation short IDs (e.g. a1, a2) addressed by this brief", {
      items: field("string", "Annotation short ID or ID"),
    }),
  },
  required: ["bottomLine", "sections"],
};

export const REVIEW_BRIEF_TOOL_SCHEMAS: Record<string, ToolDef> = {
  submit_review_brief: {
    description: "Submit or revise a structured review brief bound to the current open agent stage run and pause for human review without marking the stage delivered. Stop this turn immediately after submitting and wait for the human decision.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: field("string", "Task ID. Optional for stage tokens."),
        stageRunId: field("string", "Optional open stage run ID; stage tokens must omit it or match their own run."),
        kind: field("string", "Brief kind: decision, plan, review, handoff, or retro. Defaults to decision.", {
          enum: [...REVIEW_BRIEF_KINDS],
        }),
        title: field("string", "Optional brief title, 1 to 200 characters; defaults to the task title"),
        bottomLine: field("string", "Required one-sentence bottom-line conclusion, 1 to 400 characters"),
        sections: SECTIONS_SCHEMA,
        decisions: DECISIONS_SCHEMA,
        attachmentIds: ATTACHMENT_IDS_SCHEMA,
        approvalEffect: field("string", "Required workflow effect when approved: complete_stage advances/completes this stage; continue_stage records decisions and resumes this stage.", {
          enum: [...REVIEW_BRIEF_APPROVAL_EFFECTS],
        }),
        changeSummary: field("string", "Optional summary of changes in this revision, up to 400 characters"),
        addressedAnnotationIds: field("array", "Optional open annotation short IDs (e.g. a1, a2) from earlier revisions addressed by this revision", {
          items: field("string", "Annotation short ID or ID"),
        }),
      },
      required: ["bottomLine", "sections", "approvalEffect"],
    },
  },
  get_review_brief: {
    description: "Read a structured review brief, including its sections, decision options, recorded human choices, revision history, and annotations. Omit briefId to read the task's latest active brief.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: field("string", "Task ID. Optional for stage tokens."),
        briefId: field("string", "Optional review brief ID (brf_...). Defaults to the task's latest active brief."),
        rev: field("number", "Optional 1-based revision number. Defaults to latestRev."),
        annotationFilter: field("string", "Optional annotation filter: all, open, or addressed. Defaults to all.", {
          enum: ["all", "open", "addressed"],
        }),
      },
    },
  },
};
