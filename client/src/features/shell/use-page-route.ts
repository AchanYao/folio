import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";
import { eventsTabPath, inboxSelectionPath, isSharePath, pagePath, parsePagePath, templatesTabPath, workspacePath, type EventsTab, type TemplatesTab, type View } from "@/lib/page-route";

export const inboxHeadingHash = "#overview-inbox-heading";

export function usePageRoute(contentRef: RefObject<HTMLDivElement | null>) {
  const [route, setRoute] = useState(() => parsePagePath(window.location.pathname));
  const [locationSearch, setLocationSearch] = useState(() => window.location.search);
  const [shareLanding, setShareLanding] = useState(() => isSharePath(window.location.pathname));
  const { view, taskId } = route;
  const workspace = route.workspace ?? null;

  useEffect(() => {
    // Desk only mounts after authentication; leave the login URL untouched.
    function syncRoute() {
      const { pathname, search, hash } = window.location;
      const onShareLanding = isSharePath(pathname);
      setShareLanding(onShareLanding);
      if (onShareLanding) {
        setLocationSearch(search);
        return;
      }
      const next = parsePagePath(pathname);
      if (next.pathname !== pathname) {
        const url = next.pathname === "/" ? "/" : `${next.pathname}${search}${hash}`;
        window.history.replaceState(window.history.state, "", url);
      }
      setLocationSearch(search);
      setRoute(next);
    }
    syncRoute();
    window.addEventListener("popstate", syncRoute);
    return () => window.removeEventListener("popstate", syncRoute);
  }, []);

  function navigate(nextView: View | "share", nextTaskId: string | null = null, hash = "") {
    if (nextView === "share") {
      if (!isSharePath(window.location.pathname)) window.history.pushState(null, "", "/share");
      setLocationSearch("");
      setShareLanding(true);
      setRoute(parsePagePath("/share"));
      return;
    }
    const current = parsePagePath(window.location.pathname);
    if (
      current.view === nextView
      && current.taskId === nextTaskId
      && window.location.pathname === pagePath(nextView, nextTaskId)
      && window.location.search === ""
      && (!hash || window.location.hash === hash)
    ) return;
    window.history.pushState(null, "", `${pagePath(nextView, nextTaskId)}${hash}`);
    setLocationSearch(window.location.search);
    setShareLanding(isSharePath(window.location.pathname));
    setRoute(parsePagePath(window.location.pathname));
  }

  useEffect(() => {
    if (route.view === "overview" && window.location.hash === inboxHeadingHash) {
      contentRef.current?.querySelector<HTMLElement>(inboxHeadingHash)?.focus();
    }
  }, [route, contentRef]);

  function writeInboxUrl(selection: { taskId: string } | { done: true } | null, mode: "push" | "replace") {
    const url = inboxSelectionPath(selection);
    const state = selection ? { folio: "inbox" } : null;
    if (mode === "push") window.history.pushState(state, "", url);
    else window.history.replaceState(state, "", url);
    setLocationSearch(window.location.search);
    setRoute(parsePagePath(window.location.pathname));
  }

  function writeBoardTaskUrl(nextTaskId: string | null, mode: "push" | "replace") {
    const url = pagePath("board", nextTaskId);
    const state = nextTaskId ? { folio: "board-review" } : null;
    if (mode === "push") window.history.pushState(state, "", url);
    else window.history.replaceState(state, "", url);
    setLocationSearch(window.location.search);
    setRoute(parsePagePath(window.location.pathname));
  }

  function writeEventsTabUrl(tab: EventsTab, mode: "push" | "replace") {
    const url = eventsTabPath(tab);
    if (`${window.location.pathname}${window.location.search}` === url) return;
    const state = tab === "outbound" ? { folio: "events-outbound" } : null;
    if (mode === "push") window.history.pushState(state, "", url);
    else window.history.replaceState(state, "", url);
    setLocationSearch(window.location.search);
    setRoute(parsePagePath(window.location.pathname));
  }

  const writeTemplatesTabUrl = useCallback((tab: TemplatesTab) => {
    const url = templatesTabPath(tab);
    if (`${window.location.pathname}${window.location.search}` === url) return;
    window.history.pushState(null, "", url);
    setLocationSearch(window.location.search);
    setRoute(parsePagePath(window.location.pathname));
  }, []);

  const navigateWorkspace = useCallback((connectionId: string, workspaceId: string, agentId?: string | null, mode: "push" | "replace" = "push") => {
    const url = workspacePath(connectionId, workspaceId, agentId);
    if (`${window.location.pathname}${window.location.search}` === url) return;
    if (mode === "push") window.history.pushState(null, "", url);
    else window.history.replaceState(window.history.state, "", url);
    setLocationSearch(window.location.search);
    setShareLanding(false);
    setRoute(parsePagePath(window.location.pathname));
  }, []);

  return { view, taskId, workspace, locationSearch, shareLanding, navigate, navigateWorkspace, writeInboxUrl, writeBoardTaskUrl, writeEventsTabUrl, writeTemplatesTabUrl };
}
