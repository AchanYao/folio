import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { DisplayText } from "@/lib/messages";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { Overview } from "@/views/overview";
import { TaskDetail } from "@/views/detail";
import type { DeckMode, FactoryGroupBy } from "@/features/factory-canvas/deck-mode";
import { DeckModeSwitch, FactoryCanvas } from "@/features/factory-canvas/factory-canvas";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import type { ProjectedFreeSession } from "@/lib/free-sessions";
import type { InboxWorkspaceModel } from "./use-inbox-workspace";

export function OverviewWorkspace({
  model,
  inbox,
  activeTasks = [],
  projects,
  taskTypes = [],
  templates,
  templatesLoaded,
  templateResource,
  connections,
  onboarding,
  onEditingChange,
  onOpenTask,
  onOpenProject,
  onOpenStatus,
  onOpenAgents,
  onOpenScheduling,
  onOpenSchedules,
  onOpenDispatchSettings,
  onOpenTasks,
  onOpenCreateTask,
  onOpenWorkspace,
  onOpenFreeSession,
  includeResumableSessions = false,
  onIncludeResumableSessionsChange,
  dispatchEnabled = true,
  onNewProject,
  onProjectDeleted,
  onChanged,
  revision,
  authRequired,
  demo = false,
  visible = true,
  sseLive = false,
  detailRefreshTick = 0,
  onNeedFullConnections,
  onBindLeaveGuard,
  onBindFocusComment,
  deckMode = "tide",
  factoryGroupBy = "host",
  onDeckModeChange,
  onFactoryGroupByChange,
  watchPins,
  taskEventNotice = null,
  onExpired,
}: {
  model: InboxWorkspaceModel;
  inbox: InboxItemDto[];
  activeTasks?: TaskDto[];
  projects: ProjectDto[];
  taskTypes?: TaskTypeDto[];
  templates: WorkflowTemplateDto[];
  templatesLoaded: boolean;
  templateResource: { loaded: boolean; error: DisplayText | null; retry: () => void };
  connections: ConnectionDto[];
  onboarding?: { connected: boolean; onConnect: () => void; onOpen: (taskId: string) => void; onSkip: () => void };
  onEditingChange: (editing: boolean) => void;
  onOpenTask: (id: string, trigger?: HTMLElement | null) => void;
  onOpenProject: (id: string) => void;
  onOpenStatus: (status: string) => void;
  onOpenAgents: () => void;
  onOpenScheduling: () => void;
  onOpenSchedules?: () => void;
  onOpenDispatchSettings?: () => void;
  onOpenTasks?: () => void;
  onOpenCreateTask?: (projectId?: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onOpenFreeSession?: (session: ProjectedFreeSession) => void;
  includeResumableSessions?: boolean;
  onIncludeResumableSessionsChange?: (next: boolean) => void;
  dispatchEnabled?: boolean;
  onNewProject: () => void;
  onProjectDeleted: (id: string) => void;
  onChanged: () => void;
  revision: number;
  authRequired: boolean;
  demo?: boolean;
  visible?: boolean;
  sseLive?: boolean;
  detailRefreshTick?: number;
  onNeedFullConnections?: (needed: boolean) => void;
  onBindLeaveGuard: (guard: (action: () => void) => void) => void;
  onBindFocusComment?: (fn: (() => void) | null) => void;
  deckMode?: DeckMode;
  factoryGroupBy?: FactoryGroupBy;
  onDeckModeChange?: (next: DeckMode) => void;
  onFactoryGroupByChange?: (next: FactoryGroupBy) => void;
  watchPins?: WatchPinsModel;
  taskEventNotice?: TaskEventNotice | null;
  onExpired?: () => void;
}) {
  const t = useTranslator();
  const session = model.inboxSession;
  if (deckMode === "factory" && onDeckModeChange && onFactoryGroupByChange && watchPins) {
    return (
      <FactoryCanvas
        mode={deckMode}
        groupBy={factoryGroupBy}
        connections={connections}
        projects={projects}
        templates={templates}
        inbox={inbox}
        activeTasks={activeTasks}
        visible={visible}
        watchPins={watchPins}
        taskEventNotice={taskEventNotice}
        onModeChange={onDeckModeChange}
        onGroupByChange={onFactoryGroupByChange}
        onOpenTask={onOpenTask}
        onOpenCreateTask={onOpenCreateTask}
        onOpenWorkspace={onOpenWorkspace}
        onChanged={onChanged}
        onExpired={onExpired ?? (() => {})}
      />
    );
  }
  const deckModeSlot = onDeckModeChange ? <DeckModeSwitch mode={deckMode} onChange={onDeckModeChange} /> : null;
  return (
    <div className="inbox-workspace" data-open={model.inboxPanelOpen ? "true" : undefined} data-wide={model.wideInbox ? "true" : undefined}>
      <div className="inbox-master">
        <Overview
          projects={projects}
          templates={templates}
          templatesLoaded={templatesLoaded}
          dispatchEnabled={dispatchEnabled}
          onEditingChange={onEditingChange}
          inbox={inbox}
          activeTasks={activeTasks}
          connections={connections}
          onboarding={onboarding}
          onOpenTask={onOpenTask}
          onOpenInbox={model.openInboxTask}
          inboxView={model.inboxPanelOpen ? {
            entries: session?.rows ?? [],
            pendingCount: session?.pending.length ?? 0,
            selectedId: session?.selectedId ?? null,
            onSelect: (id) => model.openInboxTask(id, []),
            onSort: model.onInboxSort,
            onRefresh: model.onInboxRefresh,
          } : null}
          onOpenProject={onOpenProject}
          onOpenStatus={onOpenStatus}
          onOpenAgents={onOpenAgents}
          onOpenScheduling={onOpenScheduling}
          onOpenSchedules={onOpenSchedules}
          onOpenDispatchSettings={onOpenDispatchSettings}
          onOpenTasks={onOpenTasks}
          onOpenCreateTask={onOpenCreateTask}
          onOpenWorkspace={onOpenWorkspace}
          onOpenFreeSession={onOpenFreeSession}
          includeResumableSessions={includeResumableSessions}
          onIncludeResumableSessionsChange={onIncludeResumableSessionsChange}
          onNewProject={onNewProject}
          onProjectDeleted={onProjectDeleted}
          onChanged={onChanged}
          revision={revision}
          visible={visible}
          deckModeSlot={deckModeSlot}
        />
      </div>
      {model.inboxPanelOpen ? (
        <div className="inbox-detail" data-inbox-panel ref={model.panelRef}>
          {model.caughtUp && !session?.selectedId ? (
            <div className="inbox-done">
              <h2>{t("inboxDoneTitle")}</h2>
              <p>{t("inboxDoneBody")}</p>
              {(session?.pending.length ?? 0) > 0 ? <Button type="button" onClick={model.reopenInboxList}>{t("inboxRefreshList")}</Button> : null}
              <Button type="button" variant="outline" onClick={model.closeInbox}>{t("inboxClosePanel")}</Button>
            </div>
          ) : session?.selectedId ? (
            <TaskDetail
              taskId={session.selectedId}
              projects={projects}
              taskTypes={taskTypes}
              connections={connections}
              templates={templates}
              templateResource={templateResource}
              dispatchEnabled={dispatchEnabled}
              revision={revision + model.selectedReentryTick}
              visible={visible}
              sseLive={sseLive}
              refreshTick={detailRefreshTick}
              onNeedFullConnections={onNeedFullConnections}
              onChanged={onChanged}
              onClose={model.closeInbox}
              onOpenTask={onOpenTask}
              onOpenAgents={onOpenAgents}
              authRequired={authRequired}
              demo={demo}
              onBindFocusComment={onBindFocusComment}
              inbox={{
                wide: model.wideInbox,
                item: model.selectedRow?.item ?? null,
                handled: Boolean(model.selectedRow?.handled),
                departed: Boolean(model.selectedRow && model.selectedRow.departed && !model.selectedRow.handled),
                index: model.selectedIndex >= 0 ? model.selectedIndex + 1 : null,
                total: session.rows.length,
                canPrevious: model.selectedIndex > 0,
                canNext: model.selectedIndex >= 0 && model.selectedIndex < session.rows.length - 1,
                decisionsLocked: model.selectionDecisionsLocked,
                onPrevious: () => model.stepInbox(-1),
                onNext: () => model.stepInbox(1),
                onExpand: model.expandInbox,
                onInboxAction: model.onInboxAction,
                readCache: model.readDetailCache,
                writeCache: model.writeDetailCache,
                onFresh: model.onFreshDetail,
                onFreshFailed: model.onFreshFailed,
                onBindLeaveGuard,
                resetScroll: model.resetPanelScroll,
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
