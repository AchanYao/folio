export type AgentLabelDaemon = {
  updateAgent(
    agentId: string,
    updates: { name?: string; labels?: Record<string, string> },
  ): Promise<void>;
};

export async function updateDaemonAgentLabels(
  connected: boolean,
  daemon: AgentLabelDaemon | null,
  agentId: string,
  labels: Record<string, string>,
): Promise<void> {
  if (!connected || !daemon) {
    throw Object.assign(new Error("Paseo connection is not ready to update session labels."), { code: "not_live" as const });
  }
  await daemon.updateAgent(agentId, { labels });
}
