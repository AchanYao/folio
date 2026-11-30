import type { StageKind } from "./types.js";

export type IsolationRole = { role: "owner" | "follower"; ownerPosition: number };

export type IsolationStage = {
  position: number;
  kind: StageKind;
  isolateWorkspace: boolean;
  groupKey: string;
};

const AGENT_KIND: Record<string, true> = { agent: true };

export function isolationGroupKey(connectionId: string | null, cwd: string | null): string {
  const connection = (connectionId ?? "").trim();
  const trimmed = (cwd ?? "").trim();
  const directory = trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "");
  return `${connection}\0${directory}`;
}

export function isolationRoles(stages: readonly IsolationStage[]): Map<number, IsolationRole> {
  const agents = stages
    .filter((stage) => AGENT_KIND[stage.kind] === true)
    .slice()
    .sort((left, right) => left.position - right.position);
  const owners = new Map<string, number>();
  for (const stage of agents) {
    if (!stage.isolateWorkspace || owners.has(stage.groupKey)) continue;
    owners.set(stage.groupKey, stage.position);
  }
  const roles = new Map<number, IsolationRole>();
  for (const stage of agents) {
    const ownerPosition = owners.get(stage.groupKey);
    if (ownerPosition === undefined || stage.position < ownerPosition) continue;
    roles.set(stage.position, {
      role: stage.position === ownerPosition ? "owner" : "follower",
      ownerPosition,
    });
  }
  return roles;
}

export function normalizeIsolation<T extends {
  position: number;
  kind: StageKind;
  isolateWorkspace: boolean;
  connectionId: string | null;
  cwd: string | null;
}>(stages: readonly T[]): T[] {
  const roles = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolateWorkspace,
    groupKey: isolationGroupKey(stage.connectionId, stage.cwd),
  })));
  return stages.map((stage) => {
    const keep = roles.get(stage.position)?.role === "owner";
    if (stage.isolateWorkspace === keep) return stage;
    return { ...stage, isolateWorkspace: keep };
  });
}
