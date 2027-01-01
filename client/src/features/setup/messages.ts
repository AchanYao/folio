import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  setupProposalTitle: ["初始化方案", "Setup proposal"],
  setupProposalPending: ["确认前不会新建或修改任何项目和流程。", "Nothing is created or changed until you confirm."],
  setupProposalPendingWorkflow: ["确认前不会新建或修改任何流程。", "No workflow is created or changed until you confirm."],
  setupProposalPartial: ["有项目或流程没有创建成功。可以只重试失败项。", "Some items were not created. You can retry only the failed ones."],
  setupProposalPartialWorkflow: ["有流程没有创建成功。可以只重试失败项。", "Some workflows were not created. You can retry only the failed ones."],
  setupProposalApplying: ["正在创建所选项。", "Creating the selected items."],
  setupProposalApplyingWorkflow: ["正在创建所选流程。", "Creating the selected workflows."],
  setupProposalApplied: ["已按确认结果处理。", "The confirmed selection has been processed."],
  setupProposalAppliedWorkflow: ["已按确认结果处理所选流程。", "The confirmed workflows have been processed."],
  setupProposalTemplates: ["建议新建的流程", "Suggested workflows"],
  setupProposalProjects: ["建议导入的项目", "Suggested projects"],
  setupProposalConfirm: ["确认并创建所选项", "Create the selected items"],
  setupProposalConfirmWorkflow: ["确认并创建所选流程", "Create the selected workflows"],
  setupProposalRetry: ["重试失败项（{0}）", "Retry failed items ({0})"],
  setupProposalFinish: ["没有未完成项，完成确认", "Nothing is unfinished. Finish confirmation"],
  setupProposalPartialClear: ["创建过程被中断，但没有未完成的项。可以完成确认。", "Creation was interrupted, but nothing is unfinished. You can finish confirmation."],
  setupProposalPartialClearWorkflow: ["创建流程的过程被中断，但没有未完成的项。可以完成确认。", "Workflow creation was interrupted, but nothing is unfinished. You can finish confirmation."],
  setupProposalColon: ["：", ": "],
  setupProposalComma: ["、", ", "],
  setupProposalExisting: ["已存在，将跳过导入", "Already exists; import will be skipped"],
  setupProposalUnselectedTemplate: ["该流程未勾选，项目仍会导入，但不设默认流程。", "That workflow is unchecked. The project will still be imported, without a default workflow."],
  setupProposalCreated: ["已创建", "Created"],
  setupProposalAlreadyExists: ["已存在", "Already exists"],
  setupProposalUnselected: ["未勾选", "Not selected"],
  setupProposalFailed: ["失败", "Failed"],
  setupProposalBound: ["已绑定默认流程", "Default workflow bound"],
  setupProposalBindingSkipped: ["未绑定默认流程", "No default workflow"],
  setupProposalHost: ["宿主机", "Host"],
  setupProposalRoot: ["根目录", "Root"],
  setupProposalDefaultWorkflow: ["默认流程", "Default workflow"],
  setupProposalStages: ["查看阶段", "View stages"],
  setupProposalNoDefault: ["不设默认流程", "No default workflow"],
  setupProposalNoneSelected: ["请至少勾选一项。", "Select at least one item."],
  setupProposalConnectionMissing: ["宿主机已不存在", "Host no longer exists"],
  setupProposalInterrupted: ["服务重启中断了创建过程，可点击重试继续", "The server restarted during creation. Retry to continue."],
  setupProposalStageAgent: ["代理阶段", "Agent stage"],
  setupProposalStageHuman: ["人工阶段", "Human stage"],
  setupProposalStageDelay: ["定时阶段", "Delay stage"],
  setupProposalModels: ["模型", "Models"],
  setupProposalPrompt: ["提示词", "Prompt"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "setup": typeof catalog;
  }
}

export default catalog;
