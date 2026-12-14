const paths = {
  overview: "/",
  board: "/tasks",
  templates: "/templates",
  events: "/events",
  schedules: "/schedules",
  modelSwitch: "/model-switch",
  agents: "/hosts",
  settings: "/settings",
} as const;

export type View = keyof typeof paths;
type PageRoute = { view: View; taskId: string | null; pathname: string };
const views = Object.keys(paths) as View[];

export function pagePath(view: View, taskId: string | null = null): string {
  return view === "board" && taskId !== null ? `${paths.board}/${encodeURIComponent(taskId)}` : paths[view];
}

export function parsePagePath(input: string): PageRoute {
  const pathname = input.length > 1 && input.endsWith("/") ? input.slice(0, -1) : input;
  const view = views.find((candidate) => paths[candidate] === pathname);
  if (view) return { view, taskId: null, pathname };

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
