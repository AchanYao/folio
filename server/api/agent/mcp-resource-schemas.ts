import { HOST_WEIGHTS, RESOURCE_POOL_RELEASES, RESOURCE_POOL_SCOPES } from "@shared/resource-pools.js";

type ResourceJsonField = {
  type: string | string[];
  description: string;
  enum?: string[];
  items?: ResourceJsonField;
  properties?: Record<string, ResourceJsonField>;
  required?: string[];
};

export const STAGE_RESOURCE_FIELDS: Record<string, ResourceJsonField> = {
  hostWeight: {
    type: ["number", "null"],
    description: `Coarse host capacity weight for an agent stage (${HOST_WEIGHTS.join(", ")}). Defaults to 1 when omitted or null (0 for system-generated dispatch stages). Disallowed on non-agent stages.`,
  },
  resourceClaims: {
    type: ["array", "null"],
    description: "Explicit claims against global or per_project resource pools for an agent stage (0 to 32 entries). Omit or pass null for none. Disallowed on non-agent stages.",
    items: {
      type: "object",
      description: "Resource pool claim",
      properties: {
        poolId: { type: "string", description: "Target resource pool ID (must have scope global or per_project)" },
        cost: { type: "number", description: "Positive integer capacity cost (must not exceed effective pool capacity)" },
      },
      required: ["poolId", "cost"],
    },
  },
};

export const RESOURCE_POOL_LIST_FIELD: ResourceJsonField = {
  type: "array",
  description: "Full list of configured resource pools (0 to 200 entries). Omit to keep existing pools unchanged.",
  items: {
    type: "object",
    description: "Resource pool definition",
    properties: {
      id: { type: "string", description: "Existing pool ID to update; omit or leave empty to create a new pool" },
      name: { type: "string", description: "Pool display name (1 to 80 characters, no control characters or secrets)" },
      scope: { type: "string", enum: [...RESOURCE_POOL_SCOPES], description: "Pool scope: host, global, per_project, project, or workflow" },
      targetId: { type: ["string", "null"], description: "Connection ID for host, project ID for project, template ID for workflow; null or omitted for global and per_project" },
      capacity: { type: "number", description: "Positive integer capacity (1 to 100; 3 to 100 for host pools)" },
      release: { type: "string", enum: [...RESOURCE_POOL_RELEASES], description: "Release timing: run (released when paused awaiting delivery) or stage (held until stage finishes). Host pools must use run." },
      partitionCapacities: {
        type: "array",
        description: "Optional per-project capacity overrides for per_project pools only",
        items: {
          type: "object",
          description: "Per-project capacity override",
          properties: {
            projectId: { type: "string", description: "Project ID" },
            capacity: { type: "number", description: "Positive integer capacity for this project (1 to 100)" },
          },
          required: ["projectId", "capacity"],
        },
      },
    },
    required: ["name", "scope", "capacity", "release"],
  },
};

export const CONFIRM_REMOVAL_IDS_FIELD: ResourceJsonField = {
  type: "array",
  description: "Optional IDs of project or workflow auto-matched pools whose removal is explicitly confirmed while matching open tasks exist.",
  items: { type: "string", description: "Resource pool ID" },
};
