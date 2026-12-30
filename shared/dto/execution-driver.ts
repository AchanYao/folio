export type ExecutionDriverType = "paseo" | "webhook";

export function isExecutionDriverType(value: unknown): value is ExecutionDriverType {
  return value === "paseo" || value === "webhook";
}

export type ExecutionDriverCapabilities = Readonly<{
  interactiveChat: boolean; worktree: boolean; workspaceFiles: boolean; terminal: boolean; toolPermissions: boolean;
  schedules: boolean; modelCatalog: boolean; sessionReuse: boolean; modelSwitch: boolean;
}>;

function capabilities(enabled: boolean): ExecutionDriverCapabilities {
  return Object.freeze({ interactiveChat: enabled, worktree: enabled, workspaceFiles: enabled,
    terminal: enabled, toolPermissions: enabled, schedules: enabled, modelCatalog: enabled,
    sessionReuse: enabled, modelSwitch: enabled });
}

const CAPABILITIES = { paseo: capabilities(true), webhook: capabilities(false) };

export function capabilitiesForDriver(driver: ExecutionDriverType): ExecutionDriverCapabilities {
  return CAPABILITIES[driver];
}

export type ExecutionEnvironment = { hasConnection: boolean; hasCwd: boolean; hasModel: boolean; reusesWorkspace: boolean };
export type ExecutionEnvironmentGap = "connection" | "cwd" | "model";

export function validateExecutionEnvironment(driver: ExecutionDriverType, input: ExecutionEnvironment): ExecutionEnvironmentGap[] {
  const capability = capabilitiesForDriver(driver);
  const gaps: ExecutionEnvironmentGap[] = [];
  const reuse = capability.worktree && input.reusesWorkspace;
  if (!reuse && !input.hasConnection) gaps.push("connection");
  if (capability.workspaceFiles && !reuse && !input.hasCwd) gaps.push("cwd");
  if (capability.modelCatalog && !input.hasModel) gaps.push("model");
  return gaps;
}

export type WebhookDriverConfigViewDto = {
  hasUrlPathOrQuery: boolean;
  hasSigningSecret: boolean;
  customHeaderNames: string[];
  payloadTemplate: Record<string, unknown> | null;
  configGeneration: number;
};

export type DriverDispatchMetaDto = {
  deliveryId: string;
  state: "accepted" | "rejected" | "not_sent" | "unknown";
  httpStatus: number | null;
  durationMs: number | null;
  externalRunId: string | null;
  dispatchedAt: string;
  errorSummary: string | null;
};
