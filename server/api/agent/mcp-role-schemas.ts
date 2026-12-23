export type RoleToolSchema = {
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string | string[]; description: string }>;
    required?: string[];
  };
};

export const ROLE_TOOL_SCHEMAS: Record<string, RoleToolSchema> = {
  list_roles: {
    description: "List global roles with active workflow-template and open-task reference counts. Admin only.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  get_role: {
    description: "Read a global role and its active references. Provide id or roleId (validated at runtime). Admin only.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role ID" },
        roleId: { type: "string", description: "Role ID (alias for id)" },
      },
    },
  },
  create_role: {
    description: "Create a global role for optional binding on agent workflow stages (maximum 200 roles). Do not store secrets or tokens in systemPrompt. Admin only.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Role name, 1 to 80 characters after trimming, no control characters; unique case-insensitively" },
        description: { type: "string", description: "Short summary, 0 to 500 characters after trimming" },
        systemPrompt: { type: "string", description: "Role system prompt text, 1 to 20000 characters after trimming; injected after host system prompt" },
      },
      required: ["name", "systemPrompt"],
    },
  },
  update_role: {
    description: "Update a global role. Provide id or roleId (validated at runtime). version must match the current role version; stale versions return 409. Changes apply to subsequent new stage spawns without interrupting running sessions. Admin only.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role ID" },
        roleId: { type: "string", description: "Role ID (alias for id)" },
        version: { type: "number", description: "Current role version, non-negative integer. Stale versions return 409." },
        name: { type: "string", description: "Role name, 1 to 80 characters after trimming, no control characters" },
        description: { type: "string", description: "Short summary, 0 to 500 characters after trimming" },
        systemPrompt: { type: "string", description: "Role system prompt text, 1 to 20000 characters after trimming" },
      },
      required: ["version"],
    },
  },
  delete_role: {
    description: "Delete a global role when no active workflow template stage or open task stage references it (returns 409 role_in_use otherwise). Provide id or roleId (validated at runtime). Admin only.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role ID" },
        roleId: { type: "string", description: "Role ID (alias for id)" },
      },
    },
  },
};
