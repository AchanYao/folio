import { useEffect, useState } from "react";

export type OnboardingFinish = "completed" | "skipped";

type GuideInput = {
  finished: OnboardingFinish | null;
  projectsLoaded: boolean;
  connectionsLoaded: boolean;
  projects: ReadonlyArray<{ isDefault?: boolean }>;
  connections: ReadonlyArray<{ freshness?: string; connection?: string }>;
  view: string;
  onFinish: (result: OnboardingFinish) => void;
  openTask: (taskId: string) => void;
  goAgents: () => void;
  goOverview: () => void;
};

export type FirstRunOverview = {
  connected: boolean;
  onConnect: () => void;
  onOpen: (taskId: string) => void;
  onSkip: () => void;
};

export type FirstRunHost = {
  connected: boolean;
  onBack: () => void;
};

export function hasConnectedHost(connections: ReadonlyArray<{ freshness?: string; connection?: string }>): boolean {
  return connections.some((item) => item.freshness === "live" || item.connection === "connected");
}

// A missing or false isDefault is a project the user created. Only an explicit
// default project, or an empty list, keeps the first-run guide.
export function showFirstRunGuide(input: Pick<GuideInput, "finished" | "projectsLoaded" | "connectionsLoaded" | "projects">): boolean {
  if (input.finished) return false;
  if (!input.projectsLoaded || !input.connectionsLoaded) return false;
  return !input.projects.some((project) => !project.isDefault);
}

export function useFirstRunGuide(input: GuideInput): { overview?: FirstRunOverview; host: FirstRunHost | null } {
  const [hostFlow, setHostFlow] = useState(false);
  const showing = showFirstRunGuide(input);
  const connected = hasConnectedHost(input.connections);
  useEffect(() => {
    if (input.view !== "agents" || !showing) setHostFlow(false);
  }, [input.view, showing]);
  if (!showing) return { host: null };
  return {
    overview: {
      connected,
      onConnect: () => {
        setHostFlow(true);
        input.goAgents();
      },
      onOpen: (taskId) => {
        setHostFlow(false);
        input.openTask(taskId);
      },
      onSkip: () => {
        setHostFlow(false);
        input.onFinish("skipped");
      },
    },
    host: hostFlow ? { connected, onBack: input.goOverview } : null,
  };
}
