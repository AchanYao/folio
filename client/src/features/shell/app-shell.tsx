import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Keyboard, Layers, LogOut, PanelBottomOpen, PanelLeft, Search } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ExecutionDriverType } from "@shared/dto/execution-driver";
import { buildFleetForest, flattenFleetForest, isCriticalFleetAttention } from "@shared/fleet-tree";
import { SheetLensPopoverMenu, SheetLensSegmented, sheetLensLabelKey } from "@/components/sheet-lens-control";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { FOLIO_REPOSITORY_URL } from "@/lib/docs";
import { LanguageSelect, useLanguage, useTranslator, type Translator } from "@/lib/language";
import type { View } from "@/lib/page-route";
import { useSheetLens } from "@/lib/sheet-lens";
import { searchAriaKeyShortcuts, selfBootstrapAriaKeyShortcuts, sessionDrawerAriaKeyShortcuts, type ShortcutPlatform } from "@/lib/shortcuts";
import { ThemeToggle } from "@/lib/theme";
import { useMinWidth } from "@/lib/use-min-width";
import { ManageExtensionsSection } from "@/features/plugins/manage-extensions-section";
import { HorizonStatusSlot } from "@/features/plugins/slot-hosts";
import { MainDockContext } from "./main-dock";
import { shellRouteGroups } from "./navigation";

function pendingParts(text: string, count: number): { before: string; count: string; after: string } | null {
  const token = String(count);
  const index = text.indexOf(token);
  if (index < 0) return null;
  return { before: text.slice(0, index), count: token, after: text.slice(index + token.length) };
}

function freshnessText(connection: ConnectionDto, t: Translator): string {
  if (connection.freshness === "live") return t("online");
  if (connection.retrying) return t("reconnecting", connection.retryAttempt);
  if (connection.freshness === "stale") return t("offlineSnapshot");
  return t("disconnected");
}

function HostRow({ connection }: { connection: ConnectionDto }) {
  const language = useLanguage();
  const t = useTranslator();
  const summary = connection.fleetSummary;
  const forest = summary ? null : buildFleetForest(connection.agents, { scope: "active" });
  const totalSessions = summary ? summary.total : connection.agents.length;
  const runningCount = summary ? summary.running : forest!.counts.runningCount;
  const attentionCount = summary ? summary.attention : forest!.counts.attentionCount;
  const hasCriticalAttention = summary
    ? summary.hasCriticalAttention
    : attentionCount > 0 && flattenFleetForest(forest!.roots).some((node) => isCriticalFleetAttention(node.agent));
  const driver: ExecutionDriverType = connection.driverType ?? "paseo";
  const detail = connection.overviewText?.[language] ?? connection.place;
  return (
    <div className="plain-row host-row" data-host-id={connection.id}>
      <div className="chips">
        <i className={`dot ${connection.freshness === "live" ? "success" : connection.lastError ? "danger" : "neutral"}`} aria-hidden="true" />
        <strong>{connection.name}</strong>
        <Badge tone={driver === "paseo" ? "primary" : "neutral"}>{t(driver === "paseo" ? "driverPaseo" : "driverWebhook")}</Badge>
        <span className="chip" data-kind={connection.freshness === "live" ? "live" : connection.lastError ? "error" : "stale"}>{freshnessText(connection, t)}</span>
        <span className="tiny">{t("sessions", totalSessions)}</span>
        {runningCount > 0 ? <span className="chip" data-kind="running">{t("fleetOverviewRunning", runningCount)}</span> : null}
        {attentionCount > 0 ? <span className="chip" data-kind={hasCriticalAttention ? "permission" : "awaiting_delivery"}>{t("fleetOverviewAttention", attentionCount)}</span> : null}
      </div>
      <div className="host-row-detail">
        <span className="meta mono">{connection.place}</span>
        {detail && detail !== connection.place ? <span className="tiny">{detail}</span> : null}
      </div>
    </div>
  );
}

function HostsPopover({ connections, onManage }: { connections: ConnectionDto[]; onManage: () => void }) {
  const t = useTranslator();
  return (
    <>
      <div className="band-head">
        <strong className="pop-title">{t("hostsPopover")}</strong>
        <Button type="button" size="sm" variant="ghost" onClick={onManage}>{t("hosts")} →</Button>
      </div>
      {connections.length === 0 ? <p className="meta">{t("noConnectionsYetUseWebSocket")}</p> : connections.map((connection) => <HostRow key={connection.id} connection={connection} />)}
    </>
  );
}

function ManagePopover({
  view,
  authRequired,
  shortcutsOpen,
  platform,
  onGo,
  onOpenShare,
  onOpenShortcuts,
  onOpenSelfBootstrap,
  onClose,
  onSignOut,
  manageTriggerRef,
}: {
  view: View;
  authRequired: boolean;
  shortcutsOpen?: boolean;
  platform: ShortcutPlatform;
  onGo: (next: View) => void;
  onOpenShare: () => void;
  onOpenShortcuts?: (trigger?: HTMLElement | null) => void;
  onOpenSelfBootstrap?: () => void;
  onClose: () => void;
  onSignOut: () => void;
  manageTriggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslator();
  const modBootstrap = platform === "apple" ? "⌘." : "Ctrl .";
  return (
    <>
      {onOpenSelfBootstrap ? (
        <div className="manage-bootstrap-wrap">
          <button
            type="button"
            className="manage-bootstrap-action"
            aria-keyshortcuts={selfBootstrapAriaKeyShortcuts(platform)}
            onClick={() => { onClose(); onOpenSelfBootstrap(); }}
          >
            <span className="manage-bootstrap-label">
              <PanelBottomOpen size={14} aria-hidden="true" />
              <span>{t("bootstrapMenuAction")}</span>
            </span>
            <kbd className="kbd">{modBootstrap}</kbd>
          </button>
        </div>
      ) : null}
      {shellRouteGroups.map((group) => (
        <div key={group.id} className="manage-group">
          <div className="pop-section-label">{t(group.labelKey)}</div>
          <div className="manage-nav-grid">
            {group.items.map((item) => (
              <button
                key={item.view}
                type="button"
                className="manage-item"
                aria-label={t(item.labelKey)}
                aria-current={view === item.view ? "page" : undefined}
                onClick={() => { onClose(); onGo(item.view); }}
              >
                <span className="truncate">{t(item.labelKey)}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="manage-group">
        <div className="manage-nav-grid">
          <a className="manage-item" href="/share" aria-label={t("sharePage")} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onClose();
            onOpenShare();
          }}>
            <span className="truncate">{t("sharePage")}</span>
          </a>
        </div>
      </div>
      <ManageExtensionsSection onClose={onClose} />
      <div className="manage-footer">
        <div className="manage-utilities">
          <div className="manage-util-row">
            <span className="meta">{t("interfaceLanguage")}</span>
            <LanguageSelect />
          </div>
          <div className="manage-util-row manage-utility-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shortcuts-trigger"
              aria-label={t("shortcutsTrigger")}
              title={t("shortcutsTrigger")}
              aria-keyshortcuts="?"
              aria-haspopup="dialog"
              aria-expanded={shortcutsOpen}
              onClick={() => { onClose(); onOpenShortcuts?.(manageTriggerRef.current); }}
            >
              <Keyboard size={14} aria-hidden="true" />
            </Button>
            <Button asChild variant="outline" size="sm" className="github-link">
              <a href={FOLIO_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" aria-label={t("starOnGitHub")} title={t("starOnGitHub")}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 .297a12 12 0 0 0-3.793 23.388c.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.81 1.305 3.495.998.108-.776.418-1.305.762-1.605-2.665-.3-5.466-1.334-5.466-5.931 0-1.31.468-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23a11.52 11.52 0 0 1 6.006 0c2.292-1.552 3.3-1.23 3.3-1.23.654 1.652.242 2.873.118 3.176.77.84 1.235 1.912 1.235 3.221 0 4.609-2.806 5.628-5.479 5.921.43.372.814 1.102.814 2.222 0 1.606-.015 2.899-.015 3.293 0 .322.216.694.825.576A12 12 0 0 0 12 .297Z" />
                </svg>
              </a>
            </Button>
            {authRequired ? (
              <Button type="button" variant="ghost" size="sm" className="sign-out" aria-label={t("signOut")} title={t("signOut")} onClick={onSignOut}>
                <LogOut size={14} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}

export function AppShell({
  demo,
  view,
  inboxCount,
  connections,
  onGo,
  onOpenShare,
  onShowTasks,
  onOpenPending,
  authRequired,
  onExpired,
  shortcutsOpen,
  onOpenShortcuts,
  onOpenSelfBootstrap,
  bootstrapSlipOpen = false,
  sessionDrawer,
  drawer,
  onOpenSearch,
  platform,
  search,
  contentRef,
  children,
  extra,
}: {
  demo: boolean;
  view: View;
  inboxCount: number;
  connections: ConnectionDto[];
  onGo: (next: View) => void;
  onOpenShare: () => void;
  onShowTasks: () => void;
  onOpenPending: () => void;
  authRequired: boolean;
  onExpired: () => void;
  shortcutsOpen?: boolean;
  onOpenShortcuts?: (trigger?: HTMLElement | null) => void;
  onOpenSelfBootstrap?: () => void;
  bootstrapSlipOpen?: boolean;
  sessionDrawer?: {
    open: boolean;
    controlsId: string;
    hasAttention: boolean;
    triggerRef: RefObject<HTMLButtonElement | null>;
    onToggle: () => void;
    onClose: () => void;
  };
  drawer?: ReactNode;
  onOpenSearch: () => void;
  platform: ShortcutPlatform;
  search: ReactNode;
  contentRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  extra: ReactNode;
}) {
  const t = useTranslator();
  const { lens } = useSheetLens();
  const isDesktopHorizon = useMinWidth(961);
  const hostsId = useId();
  const manageId = useId();
  const lensId = useId();
  const [popover, setPopover] = useState<"hosts" | "manage" | "lens" | null>(null);
  const [mainDockHost, setMainDockHost] = useState<HTMLDivElement | null>(null);
  const hostsRef = useRef<HTMLButtonElement | null>(null);
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const lensRef = useRef<HTMLButtonElement | null>(null);
  const hostsPopRef = useRef<HTMLDivElement | null>(null);
  const managePopRef = useRef<HTMLDivElement | null>(null);
  const lensPopRef = useRef<HTMLDivElement | null>(null);
  const liveHosts = connections.filter((connection) => connection.freshness === "live").length;
  const drivers = [...new Set(connections.map((connection) => connection.driverType ?? "paseo"))].map((driver) => t(driver === "paseo" ? "driverPaseo" : "driverWebhook"));
  const hostsCapsule = connections.length === 0
    ? t("hostsCapsuleEmpty")
    : t("hostsCapsule", liveHosts, connections.length, drivers.join(" + "));
  const managementView = view !== "overview" && view !== "board" && view !== "workspace";
  const pendingLabel = t("pendingCount", inboxCount);
  const pending = inboxCount > 0 ? pendingParts(pendingLabel, inboxCount) : null;

  useEffect(() => {
    setPopover(null);
  }, [view]);

  const sessionDrawerOpen = sessionDrawer?.open ?? false;
  useEffect(() => {
    if (sessionDrawerOpen) setPopover(null);
  }, [sessionDrawerOpen]);

  useEffect(() => {
    if (!popover) return;
    const popRef = popover === "hosts" ? hostsPopRef.current : popover === "lens" ? lensPopRef.current : managePopRef.current;
    const triggerRef = popover === "hosts" ? hostsRef.current : popover === "lens" ? lensRef.current : manageRef.current;
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popRef?.contains(target) || triggerRef?.contains(target)) return;
      setPopover(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setPopover(null);
      triggerRef?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [popover]);

  const togglePopover = (target: "hosts" | "manage" | "lens") => {
    const next = popover === target ? null : target;
    setPopover(next);
    if (next !== null) sessionDrawer?.onClose();
  };

  const signOut = () => {
    setPopover(null);
    void api.request("/api/auth/logout", { method: "POST" }).then(onExpired, onExpired);
  };
  const modSearch = platform === "apple" ? "⌘K" : "Ctrl K";
  const modDrawer = platform === "apple" ? "⌘B" : "Ctrl+B";

  return (
    <div className="app-root" data-bootstrap-slip-open={bootstrapSlipOpen ? "true" : undefined}>
      {demo ? <div className="demo-banner">{t("demoBanner")}</div> : null}
      <header className="horizon" aria-label={t("globalHorizon")}>
        <div className="hz-group">
          {sessionDrawer ? (
            <button
              ref={sessionDrawer.triggerRef}
              type="button"
              className="hz-btn hz-sessions-trigger"
              aria-label={t("sessionDrawerTitle")}
              title={`${t("sessionDrawerTitle")} (${modDrawer})`}
              aria-keyshortcuts={sessionDrawerAriaKeyShortcuts(platform)}
              aria-expanded={sessionDrawer.open}
              aria-controls={sessionDrawer.controlsId}
              data-has-attention={sessionDrawer.hasAttention ? "true" : undefined}
              onClick={() => {
                setPopover(null);
                sessionDrawer.onToggle();
              }}
            >
              <PanelLeft size={15} aria-hidden="true" />
            </button>
          ) : null}
          <button type="button" className="hz-brand" aria-label="Folio" onClick={() => onGo("overview")}>
            <span className="brand-mark" aria-hidden="true">
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                <rect x="1.5" y="2" width="9" height="1.6" rx="0.8" fill="currentColor" />
                <rect x="1.5" y="5.2" width="6.8" height="1.6" rx="0.8" fill="currentColor" opacity="0.85" />
                <rect x="1.5" y="8.4" width="4.6" height="1.6" rx="0.8" fill="currentColor" opacity="0.7" />
              </svg>
            </span>
            <span className="hz-brand-text">Folio</span>
          </button>
          <span className="hz-sep hide-mob" aria-hidden="true" />
          <button type="button" className="hz-btn hz-nav-deck" aria-label={t("deck")} aria-current={view === "overview" ? "page" : undefined} onClick={() => onGo("overview")}>{t("deck")}</button>
          <button type="button" className="hz-btn hz-nav-tasks" aria-label={t("tasks")} aria-current={view === "board" ? "page" : undefined} onClick={onShowTasks}>{t("tasks")}</button>
          <span className="hz-sep hide-tab" aria-hidden="true" />
          <button
            ref={hostsRef}
            type="button"
            className="hz-btn hide-tab host-capsule"
            aria-label={hostsCapsule}
            title={hostsCapsule}
            aria-haspopup="dialog"
            aria-expanded={popover === "hosts"}
            aria-controls={hostsId}
            onClick={() => togglePopover("hosts")}
          >
            <i className={`dot ${connections.length > 0 && liveHosts === connections.length ? "success" : "neutral"}`} aria-hidden="true" />
            <span>{hostsCapsule}</span>
          </button>
        </div>
        <div className="hz-group">
          {inboxCount > 0 ? (
            <button type="button" className="hz-btn triage-alert" aria-label={pendingLabel} title={pendingLabel} onClick={onOpenPending}>
              <i className="dot warning" aria-hidden="true" />
              {pending ? (
                <span className="hz-pending-value">
                  {pending.before ? <span className="hz-pending-word">{pending.before}</span> : null}
                  <span className="hz-pending-num">{pending.count}</span>
                  {pending.after ? <span className="hz-pending-word">{pending.after}</span> : null}
                </span>
              ) : (
                <span>{pendingLabel}</span>
              )}
            </button>
          ) : (
            <span className="hz-zero hz-btn"><i className="dot success" aria-hidden="true" /><span className="hide-mob">{t("zeroPending")}</span></span>
          )}
        </div>
        <div className="hz-group">
          <HorizonStatusSlot />
          {isDesktopHorizon ? (
            <SheetLensSegmented className="hz-lens-desktop" source="horizon" />
          ) : (
            <button
              ref={lensRef}
              type="button"
              className="hz-btn hz-lens-trigger"
              aria-label={t("sheetLensTrigger", t(sheetLensLabelKey(lens)))}
              title={t("sheetLensTrigger", t(sheetLensLabelKey(lens)))}
              aria-haspopup="dialog"
              aria-expanded={popover === "lens"}
              aria-controls={lensId}
              data-sheet-lens-trigger="horizon"
              data-sheet-lens-active={lens}
              onClick={() => togglePopover("lens")}
            >
              <Layers size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="hz-btn hz-search"
            aria-label={t("searchShort")}
            aria-keyshortcuts={searchAriaKeyShortcuts(platform)}
            onClick={onOpenSearch}
          >
            <Search size={13} aria-hidden="true" />
            <span className="hide-mob">{t("searchShort")}</span>
            <kbd className="kbd hide-mob">{modSearch}</kbd>
          </button>
          <ThemeToggle />
          <button
            ref={manageRef}
            type="button"
            className="hz-btn hz-manage"
            aria-haspopup="dialog"
            aria-expanded={popover === "manage"}
            aria-controls={manageId}
            aria-label={t("manage")}
            aria-current={managementView ? "page" : undefined}
            onClick={() => togglePopover("manage")}
          >
            {t("manage")}
          </button>
        </div>
      {popover === "lens" ? (
        <div id={lensId} ref={lensPopRef} className="hz-popover lens-pop" role="dialog" aria-label={t("sheetLensLabel")}>
          <SheetLensPopoverMenu onSelect={() => setPopover(null)} />
        </div>
      ) : null}
      {popover === "hosts" ? (
        <div id={hostsId} ref={hostsPopRef} className="hz-popover hosts-pop" role="dialog" aria-label={t("hostsPopover")}>
          <HostsPopover connections={connections} onManage={() => { setPopover(null); onGo("agents"); }} />
        </div>
      ) : null}
      {popover === "manage" ? (
        <div id={manageId} ref={managePopRef} className="hz-popover manage-pop" role="dialog" aria-label={t("manageMenu")}>
          <ManagePopover
            view={view}
            authRequired={authRequired}
            shortcutsOpen={shortcutsOpen}
            platform={platform}
            onGo={onGo}
            onOpenShare={onOpenShare}
            onOpenShortcuts={onOpenShortcuts}
            onOpenSelfBootstrap={onOpenSelfBootstrap}
            onClose={() => setPopover(null)}
            onSignOut={signOut}
            manageTriggerRef={manageRef}
          />
        </div>
      ) : null}
      </header>
      <div className="main">
        <MainDockContext.Provider value={mainDockHost}>
          <div className="content" ref={contentRef}>
            {children}
          </div>
        </MainDockContext.Provider>
        <div className="main-dock" ref={setMainDockHost} />
        {drawer}
      </div>
      <Feedback />
      {extra}
      {search}
    </div>
  );
}
