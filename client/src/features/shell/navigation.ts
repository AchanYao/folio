import type { MessageKey } from "@/lib/messages";
import type { View } from "@/lib/page-route";

export type ShellRoute = { view: View; labelKey: MessageKey };
export type ShellRouteGroup = { id: string; labelKey: MessageKey; items: readonly ShellRoute[] };

export const shellRouteGroups: readonly ShellRouteGroup[] = [
  {
    id: "work",
    labelKey: "managementGroupWork",
    items: [
      { view: "overview", labelKey: "deckOverview" },
      { view: "board", labelKey: "tasksBoard" },
    ],
  },
  {
    id: "orchestration",
    labelKey: "managementGroupOrchestration",
    items: [
      { view: "templates", labelKey: "workflowTemplates" },
      { view: "roles", labelKey: "roles" },
      { view: "events", labelKey: "externalEvents" },
      { view: "schedules", labelKey: "schedules" },
      { view: "modelSwitch", labelKey: "autoModelSwitch" },
      { view: "agents", labelKey: "hosts" },
    ],
  },
  {
    id: "system",
    labelKey: "managementGroupSystem",
    items: [
      { view: "insights", labelKey: "qualityInsights" },
      { view: "settings", labelKey: "settings" },
    ],
  },
];

export const shellRoutes: readonly ShellRoute[] = shellRouteGroups.flatMap((group) => group.items);
