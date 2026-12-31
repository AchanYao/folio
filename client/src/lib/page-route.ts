const paths = {
  overview: "/",
  board: "/tasks",
  workspace: "/workspaces",
  insights: "/insights",
  templates: "/templates",
  roles: "/roles",
  events: "/events",
  schedules: "/schedules",
  modelSwitch: "/model-switch",
  agents: "/hosts",
  settings: "/settings",
} as const;

export type View = keyof typeof paths;
export type WorkspaceRoute = { connectionId: string; workspaceId: string };
type PageRoute = { view: View; taskId: string | null; workspace?: WorkspaceRoute; pathname: string };
const views = Object.keys(paths) as View[];

export function pagePath(view: View, taskId: string | null = null): string {
  return view === "board" && taskId !== null ? `${paths.board}/${encodeURIComponent(taskId)}` : paths[view];
}

export function workspacePath(connectionId: string, workspaceId: string, agentId?: string | null): string {
  const base = `${paths.workspace}/${encodeURIComponent(connectionId)}/${encodeURIComponent(workspaceId)}`;
  return agentId?.trim() ? `${base}?agent=${encodeURIComponent(agentId.trim())}` : base;
}

export function workspaceAgentFromSearch(search: string): string | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const value = params.get("agent")?.trim();
  return value ? value : null;
}

export function parsePagePath(input: string): PageRoute {
  const pathname = input.length > 1 && input.endsWith("/") ? input.slice(0, -1) : input;
  const view = views.find((candidate) => candidate !== "workspace" && paths[candidate] === pathname);
  if (view) return { view, taskId: null, pathname };

  const wsMatch = /^\/workspaces\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (wsMatch) {
    try {
      const connectionId = decodeURIComponent(wsMatch[1]!);
      const workspaceId = decodeURIComponent(wsMatch[2]!);
      if (connectionId && workspaceId && !connectionId.includes("/") && !workspaceId.includes("/")) {
        return { view: "workspace", taskId: null, workspace: { connectionId, workspaceId }, pathname };
      }
    } catch {
      // Malformed percent encoding falls back to overview.
    }
  }

  const segment = /^\/tasks\/([^/]+)$/.exec(pathname)?.[1];
  if (segment) {
    try {
      const taskId = decodeURIComponent(segment);
      if (!taskId.includes("/")) return { view: "board", taskId, pathname };
    } catch {
      // Malformed percent encoding is an unknown page, not a task lookup.
    }
  }
  return { view: "overview", taskId: null, pathname: paths.overview };
}

export function isSharePath(input: string): boolean {
  const pathname = input.length > 1 && input.endsWith("/") ? input.slice(0, -1) : input;
  return pathname === "/share";
}

export function inboxSelectionFromSearch(search: string): { taskId: string | null; done: boolean } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  if (params.get("inboxDone") === "1") return { taskId: null, done: true };
  const taskId = params.get("inbox");
  if (!taskId) return { taskId: null, done: false };
  return { taskId, done: false };
}

export function inboxSelectionPath(selection: { taskId: string } | { done: true } | null): string {
  if (!selection) return "/";
  if ("done" in selection) return "/?inboxDone=1";
  return `/?inbox=${encodeURIComponent(selection.taskId)}`;
}

export type EventsTab = "inbound" | "outbound";

export function eventsTabFromSearch(search: string): EventsTab {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return params.get("tab") === "outbound" ? "outbound" : "inbound";
}

export function eventsTabPath(tab: EventsTab): string {
  return tab === "outbound" ? `${paths.events}?tab=outbound` : paths.events;
}

export type TemplatesTab = "workflows" | "prompts";

export function templatesTabFromSearch(search: string): TemplatesTab {
  return new URLSearchParams(search).get("tab") === "prompts" ? "prompts" : "workflows";
}

export function templatesTabPath(tab: TemplatesTab): string {
  return tab === "prompts" ? `${paths.templates}?tab=prompts` : paths.templates;
}
