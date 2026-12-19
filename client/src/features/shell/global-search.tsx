import { useEffect, useRef, useState } from "react";
import type { Dispatch, KeyboardEvent as ReactKeyboardEvent, RefObject, SetStateAction } from "react";
import { Search, X } from "lucide-react";
import type { TaskDto } from "@shared/dto/task";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import type { View } from "@/lib/page-route";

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
  searchPhase: "idle" | "loading" | "ready" | "error";
  searchError: DisplayText | null;
  searchQuery: string;
  debouncedQuery: string;
  clearQuery: () => void;
  setSearchIndex: Dispatch<SetStateAction<number>>;
  setSearchReload: Dispatch<SetStateAction<number>>;
  openSearchHit: (id: string, trigger?: HTMLElement | null) => void;
  showSearchOnBoard: () => void;
  onSearchKey: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  composing: RefObject<boolean>;
};

export function useGlobalSearch({
  signedIn,
  onExpired,
  view,
  taskId,
  query,
  setQuery,
  debouncedQuery,
  clearQuery,
  searchRef,
  openSearchHit,
  showOnBoard,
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
  const [searchPhase, setSearchPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [searchError, setSearchError] = useState<DisplayText | null>(null);
  const [searchFor, setSearchFor] = useState("");
  const [searchReload, setSearchReload] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const searchSeq = useRef(0);
  const composing = useRef(false);

  useEffect(() => {
    setSearchIndex(0);
  }, [debouncedQuery]);

  useEffect(() => {
    if (!signedIn) return;
    const q = debouncedQuery.trim();
    const globalSearch = view !== "board" || taskId !== null;
    if (!q || !globalSearch) {
      setSearchHits([]);
      setSearchFor("");
      setSearchPhase("idle");
      setSearchError(null);
      return;
    }
    let stop = false;
    const seq = ++searchSeq.current;
    setSearchPhase("loading");
    setSearchHits([]);
    setSearchFor("");
    setSearchError(null);
    api.request<{ tasks: TaskDto[] }>(`/api/tasks?${new URLSearchParams({ q }).toString()}`).then((data) => {
      if (stop || seq !== searchSeq.current) return;
      setSearchHits(data.tasks);
      setSearchFor(q);
      setSearchPhase("ready");
    }).catch((err: unknown) => {
      if (stop || seq !== searchSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setSearchHits([]);
      setSearchFor("");
      setSearchPhase("error");
      setSearchError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, [signedIn, onExpired, debouncedQuery, view, taskId, searchReload]);

  useEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      event.preventDefault();
      setSearchOpen(true);
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn, searchRef]);

  useEffect(() => {
    if (!searchOpen) return;
    const onPointer = (event: PointerEvent) => {
      const wrap = searchRef.current?.closest(".search-wrap");
      if (wrap && event.target instanceof Node && wrap.contains(event.target)) return;
      setSearchOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [searchOpen, searchRef]);

  const searchQuery = query.trim();
  const searchReady = searchPhase === "ready" && searchFor.length > 0 && searchFor === searchQuery && searchFor === debouncedQuery.trim();
  const searchShown = searchReady ? searchHits.slice(0, 8) : [];
  const searchPanel = searchOpen && query.trim().length > 0 && (view !== "board" || taskId !== null);
  const searchActive = Math.min(searchIndex, Math.max(searchShown.length - 1, 0));

  function onSearchKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (searchPanel) {
        setSearchOpen(false);
        return;
      }
      if (query) clearQuery();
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
      if (!searchPanel) {
        if (searchQuery) showOnBoard();
        return;
      }
      if (!searchReady) return;
      const task = searchShown[searchActive];
      if (task) openSearchHit(task.id, event.currentTarget);
      else showSearchOnBoard();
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
    searchPhase,
    searchError,
    searchQuery,
    debouncedQuery,
    clearQuery,
    setSearchIndex,
    setSearchReload,
    openSearchHit,
    showSearchOnBoard,
    onSearchKey,
    composing,
  };
}

export function GlobalSearch({ search }: { search: GlobalSearchController }) {
  const language = useLanguage();
  const t = useTranslator();
  const active = search.searchShown[search.searchActive];
  return (
    <div className="search-wrap">
      <div className="search-field">
        <Search className="search-icon" size={14} aria-hidden="true" />
        <input
          ref={search.searchRef}
          className="search"
          role="combobox"
          aria-label={t("searchTasks")}
          aria-expanded={search.searchPanel}
          aria-controls="global-search-results"
          aria-autocomplete="list"
          aria-activedescendant={search.searchPanel && active ? `search-opt-${active.id}` : undefined}
          placeholder={t("searchPlaceholder")}
          autoComplete="off"
          value={search.query}
          onChange={(event) => { search.setQuery(event.target.value); search.setSearchOpen(true); }}
          onFocus={() => search.setSearchOpen(true)}
          onCompositionStart={() => { search.composing.current = true; }}
          onCompositionEnd={() => { requestAnimationFrame(() => { search.composing.current = false; }); }}
          onKeyDown={search.onSearchKey}
        />
        {search.query ? (
          <button type="button" className="search-clear" aria-label={t("clearSearch")} onClick={() => { search.clearQuery(); search.searchRef.current?.focus(); }}>
            <X size={14} aria-hidden="true" />
          </button>
        ) : <kbd className="search-kbd">/</kbd>}
      </div>
      {search.searchPanel ? (
        <div id="global-search-results" role="listbox" aria-label={t("searchResults")} className="search-panel" onMouseDown={(event) => event.preventDefault()}>
          <p className="visually-hidden" aria-live="polite">{search.searchReady ? t("matches", search.searchHits.length) : t("searching")}</p>
          {search.searchPhase === "error" && search.searchQuery === search.debouncedQuery.trim() ? <p className="search-status">{search.searchError ? display(search.searchError, language) : t("searchFailed")} <button type="button" className="linkish" onClick={() => search.setSearchReload((value) => value + 1)}>{t("retry")}</button></p> : null}
          {!search.searchReady && !(search.searchPhase === "error" && search.searchQuery === search.debouncedQuery.trim()) ? <p className="search-status">{t("searchingStatus")}</p> : null}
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
              onClick={() => search.openSearchHit(task.id, search.searchRef.current)}
            >
              <span className="row-title">{task.title}</span>
              <span className="search-option-meta tiny">
                <span className="search-option-project">{task.projectName}</span>
                <span className="search-option-id mono">{task.id}</span>
              </span>
            </button>
          ))}
          <button type="button" className="search-foot" onClick={search.showSearchOnBoard}>{t("viewOnTaskBoard", search.searchReady ? t("boardSearchResultCount", search.searchHits.length) : "")}</button>
        </div>
      ) : null}
    </div>
  );
}
