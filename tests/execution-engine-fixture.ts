import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import type { WorkflowEngineOptions } from "../server/domain/workflow/engine-core.js";
import { paseoDriver } from "../server/drivers/paseo-driver.js";
import { InMemoryExecutionDriverRegistry } from "../server/drivers/registry.js";

type EngineArgs = ConstructorParameters<typeof WorkflowEngine>;

export function createPaseoTestEngine(store: EngineArgs[0], bridge: EngineArgs[1], base: string, timeout?: number,
  options?: Partial<Omit<WorkflowEngineOptions, "drivers" | "readWebhookConfig">>): WorkflowEngine {
  return new WorkflowEngine(store, bridge, base, timeout, { ...options, drivers: paseoTestDrivers(bridge), readWebhookConfig: () => null });
}

export function paseoTestDrivers(bridge: EngineArgs[1]): InMemoryExecutionDriverRegistry {
  return new InMemoryExecutionDriverRegistry([paseoDriver({
    isTargetReady: (id) => bridge.sampleWorkflowConnection(id).ready,
    testConnection: async () => { throw new Error("Use the app for connection tests"); },
  })]);
}
