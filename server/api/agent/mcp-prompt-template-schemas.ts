import type { RoleToolSchema } from "./mcp-role-schemas.js";

const id = {
  id: { type: "string", description: "Prompt template ID" },
  promptTemplateId: { type: "string", description: "Alias for id" },
};
const fields = {
  name: { type: "string", description: "Unique name, 1 to 80 characters after trimming, without control characters" },
  description: { type: "string", description: "Summary, up to 500 characters after trimming" },
  content: { type: "string", description: "Nonblank prompt text, up to 20000 characters. Whitespace is preserved. Do not include secrets." },
};

export const PROMPT_TEMPLATE_TOOL_SCHEMAS = {
  list_prompt_templates: {
    description: "List global prompt templates with workflow-stage and open-task snapshot counts. Admin only.",
    inputSchema: { type: "object", properties: {} },
  },
  get_prompt_template: {
    description: "Read a prompt template and its references. Provide id or promptTemplateId. Admin only.",
    inputSchema: { type: "object", properties: id },
  },
  create_prompt_template: {
    description: "Create a reusable prompt template for agent stages. Maximum 200 templates. Admin only.",
    inputSchema: { type: "object", properties: fields, required: ["name", "content"] },
  },
  update_prompt_template: {
    description: "Update a prompt template by id or promptTemplateId. Requires its current version. Existing tasks keep their frozen snapshots. Admin only.",
    inputSchema: { type: "object", properties: { ...id, ...fields, version: { type: "number", description: "Current nonnegative integer version" } }, required: ["version"] },
  },
  delete_prompt_template: {
    description: "Delete a prompt template by id or promptTemplateId. Active workflow references block deletion; task snapshots do not. Admin only.",
    inputSchema: { type: "object", properties: id },
  },
} satisfies Record<string, RoleToolSchema>;
