import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  crystallizeActionButton: ["结晶为任务", "Crystallize"],
  crystallizeActionClose: ["收起结晶预览", "Hide preview"],
  crystallizePreviewTitle: ["顺流结晶为正式任务", "Crystallize into task"],
  crystallizePreviewSub: ["原地调整归属，显式确认生效", "Adjust project, template, and binding before confirming"],
  crystallizeTitleLabel: ["任务标题", "Task title"],
  crystallizeTitlePlaceholder: ["输入任务标题…", "Enter task title…"],
  crystallizeTitleRequired: ["请填写任务标题", "Please enter a task title"],
  crystallizeNoTemplateOption: ["不使用模板（草稿）", "No template (draft)"],
  crystallizeBindingLabel: ["绑定方式", "Binding"],
  crystallizeModeAdopt: ["原地绑定当前对话", "Adopt this session"],
  crystallizeModeDetach: ["新建独立任务", "New independent task"],
  crystallizeWorktreeFreezeWarn: ["注意：当前会话位于普通目录，原地绑定将永久关闭本任务后续阶段的 Worktree 隔离。", "Note: Adopting a non-worktree directory permanently disables Worktree isolation for subsequent stages of this task."],
  crystallizeIneligibleArchived: ["当前会话已归档，已自动切换为「新建独立任务」。", "Session is archived; switched to new independent task."],
  crystallizeIneligibleOwned: ["当前会话已归属其他任务，已自动切换为「新建独立任务」。", "Session is already bound to a task; switched to new independent task."],
  crystallizeIneligibleStatus: ["当前会话状态不支持原地接管，已自动切换为「新建独立任务」。", "Session state cannot be adopted in place; switched to new independent task."],
  crystallizeIneligiblePermissions: ["当前会话存在待处理权限请求，已自动切换为「新建独立任务」。", "Session has pending permission requests; switched to new independent task."],
  crystallizeIneligibleNoProject: ["请先选择目标项目。", "Select a target project first."],
  crystallizeIneligibleNoTemplate: ["未选择工作流模板，将以「新建独立任务」保存草稿。", "No template selected; will save as a new independent draft task."],
  crystallizeIneligibleStageKind: ["所选模板的首阶段不是可直接接管的代理阶段，已自动切换为「新建独立任务」。", "The template's first stage is not an adoptable agent stage; switched to new independent task."],
  crystallizeIneligibleConnection: ["所选项目/模板目标宿主机与当前会话不一致，已自动切换为「新建独立任务」。", "Target host differs from this session; switched to new independent task."],
  crystallizeIneligibleDirectory: ["当前目录与所选项目/模板工作目录不兼容，已自动切换为「新建独立任务」。", "Directory is incompatible with the project/template workspace; switched to new independent task."],
  crystallizeStartImmediately: ["创建后立即启动工作流", "Start workflow immediately after creating"],
  crystallizeSafeHint: ["聊天输入框 Enter 仅发送消息，绝不误触发结晶", "Pressing Enter in chat never triggers crystallization"],
  crystallizeConfirm: ["确认结晶", "Confirm crystallize"],
  crystallizeConfirming: ["正在结晶…", "Crystallizing…"],
  crystallizeRetryStart: ["重试启动", "Retry start"],
  crystallizeViewTask: ["查看任务 →", "View task →"],
  crystallizeLabelSyncWarn: ["任务已绑定，但未能同步远端会话标签（不影响当前任务）。", "Task bound, but syncing the remote session label failed (task unaffected)."],
  crystallizeUndoTitle: ["已结晶为任务 · {0}（{1}）", "Crystallized into task · {0} ({1})"],
  crystallizeUndoModeAdopt: ["原地绑定当前对话", "Adopted session"],
  crystallizeUndoModeDetach: ["独立任务", "Independent task"],
  crystallizeUndoSub: ["撤销将干净关闭并解绑草稿任务，原自由对话 100% 保留", "Undo closes and detaches the draft task while keeping this free chat intact"],
  crystallizeUndoAction: ["撤销结晶 ({0}s)", "Undo ({0}s)"],
  crystallizeUndoing: ["正在撤销…", "Undoing…"],
  crystallizeUndoCloseReason: ["顺流结晶 30 秒内原地撤销", "Undone within 30s of free-session crystallization"],
  crystallizeUndoDone: ["已撤销结晶并解绑任务，原自由对话已完整保留", "Crystallization undone; task closed and free chat preserved"],
  crystallizeUndoRemoteRunning: ["任务已关闭，原自由对话不受影响；注意新拉起的远端代理未自动停止", "Task closed and free chat untouched; note the newly started remote agent was not stopped automatically"],
  crystallizeUndoConflict: ["该任务已进入后续流程，无法直接撤销结晶", "Task has already advanced and can no longer be undone here"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "crystallize": typeof catalog;
  }
}

export default catalog;
