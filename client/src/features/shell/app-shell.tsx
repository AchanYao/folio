import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { BarChart3, Clock, GitBranch, Inbox, Keyboard, ListTodo, LogOut, PanelLeftClose, PanelLeftOpen, Radio, Repeat, Server, Settings as SettingsIcon, Settings2, UserCog } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Feedback } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { FOLIO_REPOSITORY_URL } from "@/lib/docs";
import { LanguageSelect, useTranslator, type Translator } from "@/lib/language";
import type { View } from "@/lib/page-route";
import { ThemeToggle } from "@/lib/theme";

const management = [["insights", "qualityInsights", BarChart3], ["templates", "workflowTemplates", GitBranch], ["roles", "roles", UserCog], ["events", "externalEvents", Radio], ["schedules", "schedules", Clock], ["modelSwitch", "autoModelSwitch", Repeat], ["agents", "hosts", Server]] as const;

function NavButton({ current, icon, label, short = label, count, onClick }: { current: boolean; icon: ReactNode; label: string; short?: string; count?: number; onClick: () => void }) {
  return (
    <button type="button" className="nav-btn" aria-label={label} title={label} aria-current={current ? "page" : undefined} onClick={onClick}>
      <span className="nav-label">{icon}<span className="nav-full">{label}</span><span className="nav-short">{short}</span></span>
      {count ? <span className="count">{count}</span> : null}
    </button>
  );
}

function SystemUtilities({
  scope,
  authRequired,
  t,
  onSignOut,
  shortcutsOpen,
  onOpenShortcuts,
}: {
  scope: "rail" | "manage";
  authRequired: boolean;
  t: Translator;
  onSignOut: () => void;
  shortcutsOpen?: boolean;
  onOpenShortcuts?: (trigger?: HTMLElement | null) => void;
}) {
  return (
    <div className={scope === "rail" ? "rail-utilities" : "manage-utilities"}>
      <LanguageSelect />
      <div className={scope === "rail" ? "rail-utility-actions" : "manage-utility-actions"}>
        <ThemeToggle />
        {scope === "rail" && onOpenShortcuts ? (
          <Button
            type="button"
            variant="outline"
            className="shortcuts-trigger"
            aria-label={t("shortcutsTrigger")}
            title={t("shortcutsTrigger")}
            aria-keyshortcuts="?"
            aria-haspopup="dialog"
            aria-expanded={shortcutsOpen}
            onClick={(event) => onOpenShortcuts(event.currentTarget)}
          >
            <Keyboard size={16} aria-hidden="true" />
          </Button>
        ) : null}
        <Button asChild variant="outline" className="github-link">
          <a href={FOLIO_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" aria-label={t("starOnGitHub")} title={t("starOnGitHub")}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 .297a12 12 0 0 0-3.793 23.388c.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.81 1.305 3.495.998.108-.776.418-1.305.762-1.605-2.665-.3-5.466-1.334-5.466-5.931 0-1.31.468-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23a11.52 11.52 0 0 1 6.006 0c2.292-1.552 3.3-1.23 3.3-1.23.654 1.652.242 2.873.118 3.176.77.84 1.235 1.912 1.235 3.221 0 4.609-2.806 5.628-5.479 5.921.43.372.814 1.102.814 2.222 0 1.606-.015 2.899-.015 3.293 0 .322.216.694.825.576A12 12 0 0 0 12 .297Z" />
            </svg>
          </a>
        </Button>
        {authRequired ? <Button type="button" variant="ghost" className="sign-out" aria-label={t("signOut")} title={t("signOut")} onClick={onSignOut}><LogOut size={16} aria-hidden="true" /></Button> : null}
      </div>
    </div>
  );
}

export function AppShell({
  demo,
  sidebarCollapsed,
  onToggleSidebar,
  view,
  inboxCount,
  onGo,
  onShowTasks,
  authRequired,
  onExpired,
  onNewTask,
  canCreateTask,
  shortcutsOpen,
  onOpenShortcuts,
  search,
  contentRef,
  children,
  extra,
}: {
  demo: boolean;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  view: View;
  inboxCount: number;
  onGo: (next: View) => void;
  onShowTasks: () => void;
  authRequired: boolean;
  onExpired: () => void;
  onNewTask: () => void;
  canCreateTask: boolean;
  shortcutsOpen?: boolean;
  onOpenShortcuts?: (trigger?: HTMLElement | null) => void;
  search: ReactNode;
  contentRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  extra: ReactNode;
}) {
  const t = useTranslator();
  const navId = useId();
  const [manageOpen, setManageOpen] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const managementLinks = management.map(([id, label, Icon]) => <NavButton key={id} current={view === id} label={t(label)} icon={<Icon size={16} aria-hidden="true" />} onClick={() => { setManageOpen(false); onGo(id); }} />);
  const sidebarAction = t(sidebarCollapsed ? "expandSidebar" : "collapseSidebar");
  const SidebarIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose;
  const signOut = () => {
    void api.request("/api/auth/logout", { method: "POST" }).then(onExpired, onExpired);
  };
  return (
    <div className="app-root">
      {demo ? <div className="demo-banner">{t("demoBanner")}</div> : null}
      <div className={demo ? "shell with-banner" : "shell"} data-sidebar-collapsed={sidebarCollapsed}>
        <aside className="rail">
          <div className="brand">
            <div className="brand-row">
              <button type="button" className="sidebar-toggle" aria-label={sidebarAction} title={sidebarAction} aria-expanded={!sidebarCollapsed} aria-controls={navId} onClick={onToggleSidebar}>
                <SidebarIcon size={16} aria-hidden="true" />
              </button>
              <h1>Folio</h1>
            </div>
          </div>
          <nav id={navId} className="nav" aria-label={t("mainNavigation")}>
            <p className="rail-heading">{t("work")}</p>
            <NavButton current={view === "overview"} icon={<Inbox size={16} aria-hidden="true" />} label={t("overview")} count={inboxCount || undefined} onClick={() => onGo("overview")} />
            <NavButton current={view === "board"} icon={<ListTodo size={16} aria-hidden="true" />} label={t("tasks")} onClick={onShowTasks} />
            <div className="manage-links"><p className="rail-heading">{t("manage")}</p>{managementLinks}</div>
            <button type="button" className="nav-btn manage-toggle" ref={manageButton} aria-haspopup="dialog" aria-expanded={manageOpen} aria-current={view === "settings" || management.some(([id]) => id === view) ? "page" : undefined} onClick={() => setManageOpen(true)}><span className="nav-label"><Settings2 size={16} aria-hidden="true"/>{t("manage")}</span></button>
          </nav>
          <div className="rail-footer">
            <NavButton current={view === "settings"} icon={<SettingsIcon size={16} aria-hidden="true" />} label={t("settings")} onClick={() => onGo("settings")} />
            <SystemUtilities scope="rail" authRequired={authRequired} t={t} onSignOut={signOut} shortcutsOpen={shortcutsOpen} onOpenShortcuts={onOpenShortcuts} />
          </div>
        </aside>
        <section className="main">
          <header className="topbar">
            {search}
            <div className="topbar-actions">
              <Button type="button" onClick={onNewTask} disabled={!canCreateTask}>{t("newTask")}</Button>
            </div>
          </header>
          <div className="content" ref={contentRef}>
            {children}
          </div>
        </section>
      </div>
      <Dialog open={manageOpen} onOpenChange={setManageOpen} title={t("manage")} description={t("chooseAManagementPage")} onCloseAutoFocus={(event) => { event.preventDefault(); manageButton.current?.focus(); }}>
        <nav className="manage-menu" aria-label={t("managementPages")}>{managementLinks}<NavButton current={view === "settings"} label={t("settings")} icon={<SettingsIcon size={16} aria-hidden="true" />} onClick={() => { setManageOpen(false); onGo("settings"); }} /></nav>
        <SystemUtilities scope="manage" authRequired={authRequired} t={t} onSignOut={signOut} />
        <Button type="button" variant="ghost" onClick={() => setManageOpen(false)}>{t("cancel")}</Button>
      </Dialog>
      <Feedback />
      {extra}
    </div>
  );
}
