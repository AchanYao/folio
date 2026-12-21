import { deriveLiveness } from "@shared/liveness.js";
import { AGENT_LANGUAGE, explainedErrorBody } from "../../i18n.js";
import { compatWarningErrorOf } from "../../paseo/explain.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import type { ConnectionRuntimeView } from "../../paseo/bridge-types.js";
import { relayPlace } from "../../paseo/target.js";
import type { FolioStore } from "../../store/index.js";

/**
 * Projects connection views for Agent REST and MCP in monolingual standard
 * English without changing the human connection view contract.
 */
export function presentAgentConnections(bridge: PaseoBridge, store: FolioStore): ConnectionRuntimeView[] {
  return bridge.view().flatMap((connection) => {
    const raw = store.connections.getConnection(connection.id);
    if (!raw && connection.transport === "relay") return [];
    const place = connection.transport === "relay" && raw ? relayPlace(raw.url, "en") : connection.place;
    const compatError = compatWarningErrorOf(connection);
    const compatWarning = compatError
      ? explainedErrorBody(compatError, AGENT_LANGUAGE).hint
      : connection.compatWarning;
    const lastError = connection.lastError
      ? explainedErrorBody(connection.lastError, AGENT_LANGUAGE)
      : null;
    return [{
      ...connection,
      url: place,
      place,
      lastError,
      compatWarning,
      agents: connection.agents.map((agent) => {
        const liveness = deriveLiveness({
          connection: connection.connection,
          subscription: connection.subscription,
          everObserved: true,
          agent,
          language: "en",
        });
        return { ...agent, label: liveness.label };
      }),
    }];
  });
}
