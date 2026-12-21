import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { inboxSelectionPath, pagePath, parsePagePath, type View } from "@/lib/page-route";

export const inboxHeadingHash = "#overview-inbox-heading";

export function usePageRoute(contentRef: RefObject<HTMLDivElement | null>) {
  const [route, setRoute] = useState(() => parsePagePath(window.location.pathname));
  const [locationSearch, setLocationSearch] = useState(() => window.location.search);
  const { view, taskId } = route;

  useEffect(() => {
    // Desk only mounts after authentication; leave the login URL untouched.
    function syncRoute() {
      const { pathname, search, hash } = window.location;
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

  function navigate(nextView: View, nextTaskId: string | null = null, hash = "") {
    const current = parsePagePath(window.location.pathname);
    if (current.view === nextView && current.taskId === nextTaskId && (!hash || window.location.hash === hash)) return;
    window.history.pushState(null, "", `${pagePath(nextView, nextTaskId)}${hash}`);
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

  return { view, taskId, locationSearch, navigate, writeInboxUrl, writeBoardTaskUrl };
}
