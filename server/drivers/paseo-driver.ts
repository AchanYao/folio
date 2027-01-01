import { capabilitiesForDriver, validateExecutionEnvironment } from "@shared/dto/execution-driver.js";
import type { ExecutionDriver } from "../domain/ports/execution-driver.js";

export function paseoDriver(options: Pick<ExecutionDriver, "isTargetReady" | "testConnection" | "streams" | "workspace" | "terminals">): ExecutionDriver {
  return {
    type: "paseo",
    capabilities: capabilitiesForDriver("paseo"),
    validateStageEnvironment: (input) => validateExecutionEnvironment("paseo", input),
    ...options,
    isTargetReady: (id, observedReadiness) => (observedReadiness ?? options.isTargetReady)(id),
    dispatchStage: (_input, runtime) => runtime.paseo(),
    async reconcileRun(_run, runtime) { await runtime.paseo(); return "checked"; },
    async sendContinuation(_intent, send) { return { kind: "delegated", value: await send() }; },
    readTimeoutDiagnostic: (read) => read(),
    onStageDelivered: (_run, finish) => finish(),
    onWorkflowTerminal: (_input, finish) => finish(),
  };
}
