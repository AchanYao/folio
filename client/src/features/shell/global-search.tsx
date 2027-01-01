import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, KeyboardEvent as ReactKeyboardEvent, RefObject, SetStateAction } from "react";
import { Search } from "lucide-react";
import type { TaskDto, TaskListResponseDto } from "@shared/dto/task";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import type { View } from "@/lib/page-route";
import { detectPlatform, searchAriaKeyShortcuts, type ShortcutPlatform } from "@/lib/shortcuts";
import { useExtensionCommands } from "@/features/plugins/slot-hosts";
import { shellRoutes } from "./navigation";

export type GlobalSearchCommand = {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  onRun: () => void;
};

export type GlobalSearchController = {
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  query: string;
  setQuery: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  searchPanel: boolean;
  searchShown: TaskDto[];
  searchActive: number;
  searchReady: boolean;
  searchHits: TaskDto[];
  searchTotal: number;
  searchPhase: "idle" | "loading" | "ready" | "error";
  searchError: DisplayText | null;
  searchQuery: string;
  debouncedQuery: string;
  clearQuery: () => void;
  setSearchIndex: Dispatch<SetStateAction<number>>;
  setSearchReload: Dispatch<SetStateAction<number>>;
  openSearchHit: (id: string, trigger?: HTMLElement | null) => void;
  showSearchOnBoard: () => void;
  handleEscape: () => boolean;
  onSearchKey: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  composing: RefObject<boolean>;
  searchModalOpen: boolean;
  focusSeq: number;
  selectAllOnFocus: boolean;
  openSearch: (selectAll: boolean) => void;
  closeSearch: () => void;
};

export function useGlobalSearch({
  signedIn,
  onExpired,
  query,
  setQuery,
  debouncedQuery,
  clearQuery,
  searchRef,
  openSearchHit,
  showSearchOnBoard,
}: {
  signedIn: boolean;
  onExpired: () => void;
  view: View;
  taskId: string | null;
  query: string;
  setQuery: (value: string) => void;
  debouncedQuery: string;
  clearQuery: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
  openSearchHit: (id: string, trigger?: HTMLElement | null) => void;
  showOnBoard: () => void;
  showSearchOnBoard: () => void;
}): GlobalSearchController {
  const [searchHits, setSearchHits] = useState<TaskDto[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchPhase, setSearchPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [searchError, setSearchError] = useState<DisplayText | null>(null);
  const [searchFor, setSearchFor] = useState("");
  const [searchReload, setSearchReload] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [selectAllOnFocus, setSelectAllOnFocus] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const searchSeq = useRef(0);
  const composing = useRef(false);

  useEffect(() => {
    setSearchIndex(0);
  }, [debouncedQuery]);

  useEffect(() => {
    if (!signedIn) return;
    const q = debouncedQuery.trim();
    if (!q) {
      setSearchHits([]);
      setSearchTotal(0);
      setSearchFor("");
      setSearchPhase("idle");
      setSearchError(null);
      return;
    }
    let stop = false;
    const seq = ++searchSeq.current;
    setSearchPhase("loading");
    setSearchHits([]);
    setSearchTotal(0);
    setSearchFor("");
    setSearchError(null);
    api.request<TaskListResponseDto>(`/api/tasks?${new URLSearchParams({ q, summary: "true", limit: "8" }).toString()}`).then((data) => {
      if (stop || seq !== searchSeq.current) return;
      setSearchHits(data.tasks);
      setSearchTotal(data.total ?? data.tasks.length);
      setSearchFor(q);
      setSearchPhase("ready");
    }).catch((err: unknown) => {
      if (stop || seq !== searchSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setSearchHits([]);
      setSearchTotal(0);
      setSearchFor("");
      setSearchPhase("error");
      setSearchError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, [signedIn, onExpired, debouncedQuery, searchReload]);

  const searchQuery = query.trim();
  const searchReady = searchPhase === "ready" && searchFor.length > 0 && searchFor === searchQuery && searchFor === debouncedQuery.trim();
  const searchShown = searchReady ? searchHits.slice(0, 8) : [];
  const searchPanel = searchOpen && modalOpen && query.trim().length > 0;
  const searchActive = Math.min(searchIndex, Math.max(searchShown.length - 1, 0));

  const modalOpenRef = useRef(modalOpen);
  modalOpenRef.current = modalOpen;
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const queryRef = useRef(query);
  queryRef.current = query;
  const clearQueryRef = useRef(clearQuery);
  clearQueryRef.current = clearQuery;

  const openSearch = useCallback((selectAll: boolean) => {
    setModalOpen(true);
    setSearchOpen(true);
    setSelectAllOnFocus(selectAll);
    setFocusSeq((value) => value + 1);
  }, []);

  const closeSearch = useCallback(() => {
    setModalOpen(false);
    setSearchOpen(false);
  }, []);

  const handleEscape = useCallback((): boolean => {
    if (!modalOpenRef.current || composing.current) return false;
    if (searchOpenRef.current && queryRef.current.trim().length > 0) {
      // Step 1: dismiss the result list while keeping the typed query.
      setSearchOpen(false);
      setSelectAllOnFocus(false);
      setFocusSeq((value) => value + 1);
      return true;
    }
    if (queryRef.current.trim().length > 0) {
      // Step 2: clear the query without closing the modal.
      clearQueryRef.current();
      setSearchOpen(false);
      setSelectAllOnFocus(false);
      setFocusSeq((value) => value + 1);
      return true;
    }
    // Step 3: close the modal.
    closeSearch();
    return true;
  }, [closeSearch]);

  function onSearchKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (handleEscape()) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopPropagation();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      if (!searchPanel) return;
      event.preventDefault();
      setSearchIndex((index) => Math.min(index + 1, Math.max(searchShown.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      if (!searchPanel) return;
      event.preventDefault();
      setSearchIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!searchPanel) return;
      if (!searchReady) return;
      const task = searchShown[searchActive];
      if (task) {
        closeSearch();
        openSearchHit(task.id, event.currentTarget);
      } else {
        closeSearch();
        showSearchOnBoard();
      }
    }
  }

  return {
    setSearchOpen,
    query,
    setQuery,
    searchRef,
    searchPanel,
    searchShown,
    searchActive,
    searchReady,
    searchHits,
    searchTotal,
    searchPhase,
    searchError,
    searchQuery,
    debouncedQuery,
    clearQuery,
    setSearchIndex,
    setSearchReload,
    openSearchHit,
    showSearchOnBoard,
    handleEscape,
    onSearchKey,
    composing,
    searchModalOpen: modalOpen,
    focusSeq,
    selectAllOnFocus,
    openSearch,
    closeSearch,
  };
}

export function GlobalSearch({
  search,
  platform,
  singleKeyEnabled = true,
  commands = [],
  onNavigate,
}: {
  search: GlobalSearchController;
  platform?: ShortcutPlatform;
  singleKeyEnabled?: boolean;
  commands?: readonly GlobalSearchCommand[];
  onNavigate: (view: View) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const extCommands = useExtensionCommands();
  const [commandIndex, setCommandIndex] = useState(0);
  const { searchModalOpen, handleEscape } = search;
  const active = search.searchShown[search.searchActive];
  const resolvedPlatform = platform ?? detectPlatform();
  const previousFocus = useRef<HTMLElement | null>(null);
  const opened = useRef(false);
  const modalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (search.searchModalOpen) {
      if (!opened.current) {
        opened.current = true;
        previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      const input = search.searchRef.current;
      input?.focus();
      if (search.selectAllOnFocus && input && input.value.length > 0) input.select();
      return;
    }
    if (!opened.current) return;
    opened.current = false;
    const target = previousFocus.current;
    previousFocus.current = null;
    if (target?.isConnected) target.focus();
  }, [search.searchModalOpen, search.focusSeq, search.selectAllOnFocus, search.searchRef]);

  useEffect(() => {
    if (!searchModalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleEscape();
        return;
      }
      if (event.key !== "Tab") return;
      const modal = modalRef.current;
      if (!modal) return;
      const focusable = [...modal.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )].filter((element) => !element.hasAttribute("hidden") && element.getAttribute("aria-hidden") !== "true");
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === first || !(current instanceof Node) || !modal.contains(current)) {
          event.preventDefault();
          last.focus();
        }
      } else if (current === last || !(current instanceof Node) || !modal.contains(current)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [searchModalOpen, handleEscape]);

  useEffect(() => {
    setCommandIndex(0);
  }, [search.searchQuery]);

  if (!search.searchModalOpen) return null;
  const needle = search.searchQuery.toLocaleLowerCase();
  const allCommands = [...commands, ...extCommands].filter((cmd) => (
    !needle
    || cmd.label.toLocaleLowerCase().includes(needle)
    || (cmd.description?.toLocaleLowerCase().includes(needle) ?? false)
  ));
  const activeCommandIndex = Math.min(commandIndex, Math.max(allCommands.length - 1, 0));
  const routes = shellRoutes
    .map((route) => ({ view: route.view, label: t(route.labelKey) }))
    .filter((route) => !needle || route.label.toLocaleLowerCase().includes(needle));
  const errorForQuery = search.searchPhase === "error" && search.searchQuery === search.debouncedQuery.trim();
  const commandNavActive = allCommands.length > 0 && (!search.searchPanel || errorForQuery || (search.searchReady && search.searchShown.length === 0));

  function handleInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (commandNavActive && !event.nativeEvent.isComposing && !search.composing.current && event.keyCode !== 229) {
      const maxIndex = Math.max(allCommands.length - 1, 0);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setCommandIndex((idx) => Math.min(Math.min(idx, maxIndex) + 1, maxIndex));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setCommandIndex((idx) => Math.max(Math.min(idx, maxIndex) - 1, 0));
        return;
      }
      if (event.key === "Enter") {
        const picked = allCommands[activeCommandIndex];
        if (picked) {
          event.preventDefault();
          search.closeSearch();
          picked.onRun();
          return;
        }
      }
    }
    search.onSearchKey(event);
  }

  return (
    <div className="cmd-layer">
      <div className="overlay-backdrop" aria-hidden="true" onClick={search.closeSearch} />
      <div ref={modalRef} className="cmd-modal" role="dialog" aria-modal="true" aria-label={t("searchModal")}>
        <div className="cmd-head search-wrap">
          <div className="search-field">
            <Search className="search-icon" size={14} aria-hidden="true" />
            <input
              ref={search.searchRef}
              className="search"
              role="combobox"
              aria-label={t("searchTasks")}
              aria-keyshortcuts={searchAriaKeyShortcuts(resolvedPlatform)}
              aria-expanded={search.searchPanel}
              aria-controls="global-search-results"
              aria-autocomplete="list"
              aria-activedescendant={search.searchPanel && active ? `search-opt-${active.id}` : undefined}
              placeholder={t("searchPlaceholder")}
              autoComplete="off"
              value={search.query}
              onChange={(event) => { search.setQuery(event.target.value); search.setSearchOpen(true); }}
              onCompositionStart={() => { search.composing.current = true; }}
              onCompositionEnd={() => { requestAnimationFrame(() => { search.composing.current = false; }); }}
              onKeyDown={handleInputKeyDown}
            />
            <div className="cmd-head-actions">
              {search.query ? (
                <button
                  type="button"
                  className="search-clear"
                  aria-label={t("clearSearch")}
                  onClick={() => { search.clearQuery(); search.searchRef.current?.focus(); }}
                >
                  <span className="search-clear-label">{t("clearSearchShort")}</span>
                </button>
              ) : singleKeyEnabled ? <kbd className="search-kbd" aria-hidden="true">/</kbd> : null}
              {search.query || singleKeyEnabled ? <span className="cmd-head-sep" aria-hidden="true" /> : null}
              <button
                type="button"
                className="cmd-close"
                aria-label={t("closeSearch")}
                title={t("closeSearch")}
                onClick={search.closeSearch}
              >
                <kbd className="cmd-close-kbd" aria-hidden="true">Esc</kbd>
              </button>
            </div>
          </div>
        </div>
        {search.searchPanel ? (
          <div id="global-search-results" role="listbox" aria-label={t("searchResults")} className="search-panel" onMouseDown={(event) => event.preventDefault()}>
            <p className="visually-hidden" aria-live="polite">{search.searchReady ? t("matches", search.searchTotal) : t("searching")}</p>
            {errorForQuery ? <p className="search-status">{search.searchError ? display(search.searchError, language) : t("searchFailed")} <button type="button" className="linkish" onClick={() => search.setSearchReload((value) => value + 1)}>{t("retry")}</button></p> : null}
            {!search.searchReady && !errorForQuery ? <p className="search-status">{t("searchingStatus")}</p> : null}
            {search.searchReady && search.searchHits.length === 0 ? (
              <div className="search-status">
                <p>{t("noMatchingTasks")}</p>
                <button type="button" className="linkish" onClick={search.clearQuery}>{t("clearSearch")}</button>
              </div>
            ) : null}
            {search.searchShown.map((task, index) => (
              <button
                key={task.id}
                id={`search-opt-${task.id}`}
                type="button"
                role="option"
                aria-selected={index === search.searchActive}
                className="search-option"
                data-active={index === search.searchActive}
                onMouseEnter={() => search.setSearchIndex(index)}
                onClick={() => { search.closeSearch(); search.openSearchHit(task.id, search.searchRef.current); }}
              >
                <span className="row-title">{task.title}</span>
                <span className="search-option-meta tiny">
                  <span className="search-option-project">{task.projectName}</span>
                  <span className="search-option-id mono">{task.id}</span>
                </span>
              </button>
            ))}
            <button type="button" className="search-foot" onClick={() => { search.closeSearch(); search.showSearchOnBoard(); }}>{t("viewOnTaskBoard", search.searchReady ? t("boardSearchResultCount", search.searchTotal) : "")}</button>
          </div>
        ) : null}
        {allCommands.length > 0 ? (
          <div className="cmd-commands">
            <div className="pop-section-label">{t("extCommandSectionLabel")}</div>
            <div className="cmd-command-list">
              {allCommands.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  className="cmd-command-item"
                  data-active={commandNavActive && idx === activeCommandIndex ? "true" : undefined}
                  onMouseEnter={() => setCommandIndex(idx)}
                  onClick={() => { search.closeSearch(); cmd.onRun(); }}
                >
                  <span className="truncate">{cmd.label}</span>
                  {cmd.shortcut ? <kbd className="kbd">{cmd.shortcut}</kbd> : cmd.description ? <span className="tiny truncate">{cmd.description}</span> : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {routes.length > 0 ? (
          <div className="cmd-routes">
            <div className="pop-section-label">{t("goToRoutes")}</div>
            <div className="cmd-route-grid">
              {routes.map((route) => (
                <button
                  key={route.view}
                  type="button"
                  className="cmd-route"
                  aria-label={route.label}
                  onClick={() => { search.closeSearch(); onNavigate(route.view); }}
                >
                  <span className="truncate">{route.label}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
