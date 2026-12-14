import type { ErrorTranslationsDto, ExplainedError, FolioLanguage, LocalizedTextDto } from "@shared/types.js";

/**
 * Server-side localization for the human HTTP interface only.
 *
 * The request language never changes which error is raised, the status code,
 * the `error.code`, or anything written to the database. It only selects the
 * `message` / `hint` returned to the browser. Agent REST and MCP requests are
 * always served in the legacy Chinese wording (see `requestLanguage`).
 *
 * Dynamic templates (validation helpers that interpolate field labels) are
 * translated from the same structured parts used to build the Chinese text:
 * the field-name table plus one suffix rule per message family.
 */

export type RequestLanguage = { language: FolioLanguage; explicit: boolean };

export const LEGACY_LANGUAGE: RequestLanguage = { language: "zh-CN", explicit: false };

type LocalizedErrorBody = LocalizedTextDto & { code: string; translations?: ErrorTranslationsDto };

export function requestLanguage(headerValue: string | undefined): RequestLanguage {
  if (headerValue === "zh-CN" || headerValue === "en") return { language: headerValue, explicit: true };
  return LEGACY_LANGUAGE;
}

/** For the initial Web document only; the human API uses requestLanguage. */
export function browserLanguage(acceptLanguage: string | undefined): FolioLanguage {
  let language: FolioLanguage = "en";
  let bestWeight = 0;
  for (const entry of (acceptLanguage ?? "").split(",")) {
    const [tag = "", ...parameters] = entry.split(";");
    const primary = tag.trim().split("-", 1)[0]?.toLowerCase();
    if (primary !== "zh" && primary !== "en") continue;
    const quality = parameters.map((part) => part.trim()).find((part) => /^q(?:\s*=|$)/i.test(part));
    // HTTP qvalues are decimal with at most three fractional digits, unlike Number's input grammar.
    const qvalue = quality?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i)?.[1];
    if (quality !== undefined && qvalue === undefined) continue;
    const weight = qvalue === undefined ? 1 : Number(qvalue);
    if (weight > bestWeight) {
      language = primary === "zh" ? "zh-CN" : "en";
      bestWeight = weight;
      if (weight === 1) break;
    }
  }
  return language;
}

export function errorBody(
  input: { code: string; message: string; hint?: string; englishMessage?: string },
  request: RequestLanguage,
  external = false,
): LocalizedErrorBody {
  const chinese = { message: input.message, hint: input.hint };
  if (!request.explicit || external) return { code: input.code, ...chinese };
  const english: LocalizedTextDto = {
    message: input.englishMessage ?? englishErrorMessage(input.message),
    hint: input.hint === undefined ? undefined : lookup(ERROR_HINT_EN, input.hint) ?? templatedHint(input.hint) ?? input.hint,
  };
  const translations = { "zh-CN": chinese, en: english };
  return { code: input.code, ...translations[request.language], translations };
}

/**
 * Localizes an explained connection error (already scrubbed by the bridge) for
 * the human interface, keeping both copies so a language switch needs no refetch.
 */
export function explainedErrorBody(input: ExplainedError, request: RequestLanguage): ExplainedError {
  const body = errorBody(input, request);
  return {
    code: body.code,
    message: body.message,
    hint: body.hint ?? input.hint,
    ...(body.translations ? { translations: body.translations } : {}),
  };
}

export function englishErrorMessage(text: string): string {
  return lookup(ERROR_MESSAGE_EN, text) ?? templatedMessage(text) ?? text;
}

function lookup(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

const FIELD_LABEL_EN: Record<string, string> = {
  "Webhook 密钥": "Webhook secret",
  injectFolioMcp: "Folio MCP injection",
  "下一步": "Next action",
  "事件源名称": "Event source name",
  "交付摘要": "Delivery summary",
  "产物名称": "Artifact label",
  "代理": "Agent",
  "代理名称": "Agent name",
  "令牌名": "Token name",
  "会话": "Session",
  "候选模型": "Model candidate",
  "关联任务": "Linked task",
  "关联类型": "Link relation",
  "口令": "Passphrase",
  "名字": "Name",
  "名称": "Name",
  "字段": "Field",
  "密码": "Password",
  "工作目录": "Working directory",
  "幂等键": "Idempotency key",
  "思考档": "Thinking level",
  "打回原因": "Send-back reason",
  "超限引导提示词": "Send-back guidance",
  "打回阶段": "Send-back stage",
  "提示词": "Prompt",
  "来源类型": "Source type",
  "标题": "Title",
  "模型": "Model",
  "模式": "Mode",
  "模板": "Template",
  "模板名": "Template name",
  "模板说明": "Template description",
  "状态": "Status",
  "端点": "Endpoint",
  "简介": "Summary",
  "解锁阶段": "Unlock stage",
  "评论": "Comment",
  "说明": "Description",
  "负责人": "Owner",
  "过期时间": "Expiry",
  "运行": "Run",
  "连接": "Connection",
  "连接名": "Connection name",
  "退回说明": "Send-back note",
  "链接": "Link",
  "阶段名": "Stage name",
  "阶段类型": "Stage kind",
  "阶段说明": "Stage description",
  "阶段": "Stage",
  "模板阶段": "Template stage",
  "项目": "Project",
  "项目名": "Project name",
  "验收人": "Reviewer",
  "验收标准": "Acceptance criteria",
  "默认模板": "Default template",
  "默认目录": "Default directory",
  "默认连接": "Default connection",
};

function labelEn(label: string): string {
  const trimmed = label.trim();
  return lookup(FIELD_LABEL_EN, trimmed) ?? trimmed;
}

function templatedMessage(zh: string): string | null {
  let match = /^(.+)需要是文字。$/.exec(zh);
  if (match?.[1]) return `${labelEn(match[1])} must be a string.`;
  match = /^(.+)需要是布尔值。$/.exec(zh);
  if (match?.[1]) return `${labelEn(match[1])} must be true or false.`;
  match = /^(.+)类型不对。$/.exec(zh);
  if (match?.[1]) return `${labelEn(match[1])} has the wrong type.`;
  match = /^(.+)不能为空。$/.exec(zh);
  if (match?.[1]) return `${labelEn(match[1])} cannot be empty.`;
  match = /^(.+)太长。$/.exec(zh);
  if (match?.[1]) return `${labelEn(match[1])} is too long.`;
  match = /^不能修改字段：(.*)。$/.exec(zh);
  if (match?.[1] !== undefined) return `Cannot modify fields: ${match[1]}.`;
  match = /^同项目前面的阶段「(.*)」已开独立 worktree，后面的阶段会复用它，不能再开。$/.exec(zh);
  if (match?.[1] !== undefined) {
    return `An earlier stage “${match[1]}” in this project already has an isolated worktree; later stages reuse it and cannot open another.`;
  }
  return null;
}

function templatedHint(zh: string): string | null {
  let match = /^本应用按 (.*) 的公开接口编写。请升级本机 Paseo 后再试。原始信息：(.*)$/.exec(zh);
  if (match?.[1] !== undefined) {
    return `This app targets the public API of ${match[1]}. Upgrade the local Paseo and try again. Original message: ${match[2] ?? ""}`;
  }
  match = /^本应用按 (.*) 校验 schedule 响应。守护进程返回了无法通过该协议的报文。原始信息：(.*)$/.exec(zh);
  if (match?.[1] !== undefined) {
    return `This app validates schedule responses against ${match[1]}. The daemon returned a message that does not pass that protocol. Original message: ${match[2] ?? ""}`;
  }
  match = /^本应用按 (.*) 调用 schedule RPC。0\.15\.x 等旧守护进程可能没有这些接口或字段。原始信息：(.*)$/.exec(zh);
  if (match?.[1] !== undefined) {
    return `This app calls schedule RPC against ${match[1]}. Older daemons such as 0.15.x may not have these methods or fields. Original message: ${match[2] ?? ""}`;
  }
  return null;
}

/**
 * Exact Chinese -> English table for the human-facing errors. Entries are the
 * original `HttpError` message strings; the Chinese text itself is never
 * changed, so legacy clients, stored errors and agent responses stay as-is.
 */
const ERROR_MESSAGE_EN: Record<string, string> = {
  "核对状态必须是布尔值。": "The checked value must be a boolean.",
  "缺少有效的验收清单版本，请刷新后重试。": "Refresh to get the current acceptance checklist, then try again.",
  "验收清单已更新。本次勾选未保存，请重新核对。": "The acceptance checklist has changed. Your check was not saved; review the refreshed checklist.",
  "验收项不存在，可能已被编辑。请刷新后重试。": "This acceptance item no longer exists. Refresh and try again.",
  "这条连接不能读取分支。": "This connection cannot read branches.",
  "无法保存附件。": "Could not save the attachment.",
  "当前站点未启用口令。": "This site has no passphrase set.",
  "任务已关闭。": "The task is already closed.",
  "关闭原因须为 1–4000 字符。": "The close reason must be 1–4,000 characters.",
  "expectedRunId 必须是运行 ID 或 null。": "expectedRunId must be a run ID or null.",
  "请使用专用关闭操作。": "Use the dedicated close action.",
  "Folio 只接受环回地址或已允许的主机名。": "Folio only accepts loopback addresses or allowed hostnames.",
  "不认识的状态。": "Unknown status.",
  "不认识的优先级。": "Unknown priority.",
  "客户端令牌只支持 admin 权限。": "Client tokens only support admin access.",
  "客户端令牌必须能够代过纯人工阶段。": "Client tokens must be able to pass human-only stages on your behalf.",
  "任务不存在。": "Task not found.",
  "令牌无效或已吊销。": "The token is invalid or revoked.",
  "任务不能关联自己。": "A task cannot link to itself.",
  "任务已验收，不能再派发。": "The task is already accepted and cannot be dispatched again.",
  "任务受阻或已失败，不能结单。": "The task is blocked or failed and cannot be closed.",
  "任务已完成，不能再改需求正文。": "The task is completed; its requirement text can no longer be changed.",
  "任务已经验收。": "The task has already been accepted.",
  "任务没有流程阶段。": "The task has no workflow stages.",
  "任务还没有进入阶段。": "The task has not entered a stage yet.",
  "代理只能交付自己的阶段运行。": "An agent can only deliver its own stage run.",
  "代理不能交付定时等待阶段。": "An agent cannot deliver a timed-wait stage.",
  "代理不能交付纯人工阶段。": "An agent cannot deliver a human-only stage.",
  "不能交付这个阶段。": "This stage cannot be delivered.",
  "与 Paseo 通信中断，恢复查证前不能执行此操作。": "Communication with Paseo is down; this action is unavailable until verification recovers.",
  "关联不存在。": "Link not found.",
  "口令不对。": "Incorrect passphrase.",
  "只接受 http(s) 链接，或本机路径。": "Only http(s) links or local paths are accepted.",
  "只有待验收的任务可以退回。": "Only tasks awaiting acceptance can be sent back.",
  "只有待验收的任务可以验收通过。运行时结束不会自动变成完成。": "Only tasks awaiting acceptance can be accepted. A finished run does not complete the task automatically.",
  "只有人可以打回阶段。": "Only a human can send a stage back.",
  "只有定时阶段可以设置等待时间。": "Only timed stages can set a wait.",
  "只有阻塞关联可以指定解锁阶段。": "Only blocking links can specify an unlock stage.",
  "只能打回到当前或更早的阶段。": "You can only send back to the current or an earlier stage.",
  "只能打回到更早的阶段。": "You can only send back to an earlier stage.",
  "只能打回当前阶段。": "You can only send back the current stage.",
  "同一次派发还在处理，没有再次发送。": "The same dispatch is still being processed; nothing was sent again.",
  "含 Agent 阶段的模板必须选择加载模型列表的宿主机。": "A template with agent stages must select a host that loads the model list.",
  "完成只能由人在待验收时点验收通过。": "Only a human can mark a task done by accepting it while it awaits acceptance.",
  "宿主机当前未连接。": "The host is not connected.",
  "工作目录不能为空。": "Working directory cannot be empty.",
  "已完成的流程任务不能从看板改状态，请打回阶段重开。": "A completed workflow task cannot change status from the board. Send back a stage to reopen it.",
  "守护进程没有接受这次提示。": "The daemon did not accept this prompt.",
  "实时目录里没有这个会话。没有发送。": "The live directory has no such session. Nothing was sent.",
  "定时器只能交付到期的定时阶段。": "A timer can only deliver a timed stage that is due.",
  "定时任务不存在。": "Schedule not found.",
  "定时任务不接受注入 MCP。": "Schedules do not accept MCP injection.",
  "定时任务操作失败。": "The schedule operation failed.",
  "定时任务目标格式不正确。": "The schedule target is not in the right format.",
  "请用 target 指定已有 Agent，不能在顶层提交 agentId 或 targetType。": "Name an existing Agent with target. Do not send agentId or targetType at the top level.",
  "指向已有 Agent 时不能同时填写新建会话的模型、目录或运行方式。": "An existing Agent target cannot also include model, directory, or runtime fields for a new session.",
  "已有 Agent 的标识需要是 GUID。": "The existing Agent identifier must be a GUID.",
  "不能同时提交新建会话配置和顶层的模型、目录或运行方式。": "Do not send a new-session config together with top-level model, directory, or runtime fields.",
  "新建会话需要提供配置。": "A new session target needs a config.",
  "不支持的定时任务目标类型。": "This schedule target type is not supported.",
  "创建后不能修改定时任务目标。": "The schedule target cannot be changed after it is created.",
  "核验目标 Agent 失败，未创建定时任务。": "The target Agent could not be checked, so no schedule was created.",
  "该宿主机上不存在此 Agent，未创建定时任务。": "This host has no such Agent, so no schedule was created.",
  "该 Agent 已归档，不能作为定时任务目标。": "This Agent is archived and cannot be a schedule target.",
  "该 Agent 已关闭且不可续跑，不能作为定时任务目标。": "This Agent is closed and cannot be resumed, so it cannot be a schedule target.",
  "Paseo 连接已变化，未创建定时任务。": "The Paseo connection changed, so no schedule was created.",
  "该宿主机版本暂不支持定时任务或返回了不兼容的协议格式。": "This host version does not support schedules yet, or it returned an incompatible protocol format.",
  "该宿主机版本暂不支持定时任务或该字段。": "This host version does not support schedules or this field yet.",
  "定时阶段不能关闭自动推进。": "A timed stage cannot disable auto-advance.",
  "定时阶段不能配置模型或并行隔离。": "A timed stage cannot configure a model or parallel isolation.",
  "定时阶段必须且只能设置一种等待方式。": "A timed stage must set exactly one wait mode.",
  "代理的对账状态已变化，请根据当前状态重新决定是否打回。": "The Agent's verification status changed. Check the current state before deciding whether to send it back.",
  "当前阶段和开放运行不一致。": "The current stage and the open run do not match.",
  "当前阶段未开启允许 Agent 编辑任务需求正文的权限。": "This stage does not allow the agent to edit the task requirement text.",
  "当前阶段正在启动代理，请等待创建完成或目录对账后再打回。": "This stage is starting an Agent. Wait for creation or directory reconciliation before sending it back.",
  "打回草稿的待对账状态需要是布尔值。": "The send-back draft's reconciliation status must be a boolean.",
  "打回提示阈值、默认打回目标和超限引导提示词请在流程模板配置，不支持在任务内修改。": "Configure the send-back guidance threshold, default send-back target, and guidance in the workflow template; they cannot be changed per task.",
  "打回原因不能为空。": "Send-back reason cannot be empty.",
  "打回原因太长。": "Send-back reason is too long.",
  "打回目标阶段不存在。": "Send-back target stage not found.",
  "提交的内容与当前任务正文一致，未产生变更。": "The submitted content matches the current task text; no change was made.",
  "无法读取附件。": "The attachment cannot be read.",
  "没有默认打回目标，必须指定更早的阶段。": "There is no default send-back target; specify an earlier stage.",
  "派发记录丢失。": "Dispatch record is missing.",
  "流程已经启动。": "The workflow has already started.",
  "阶段运行已失败，请打回重做。": "Send the failed stage back to redo it.",
  "流程模板不存在。": "Workflow template not found.",
  "流程模板没有阶段，不能设为默认。": "The workflow template has no stages and cannot be set as default.",
  "流程模板没有阶段，不能用来建任务。": "The workflow template has no stages and cannot be used to create a task.",
  "流程任务由工作流引擎自动派发，不支持手工旧派发。": "Workflow tasks are dispatched automatically by the workflow engine; legacy manual dispatch is not supported.",
  "来源不被接受。": "Origin not accepted.",
  "来源类型不能为空。": "Source type cannot be empty.",
  "缺少稳定的幂等键。重复点击必须带同一个键，才不会多发一次。": "Missing a stable idempotency key. Repeated clicks must use the same key so the prompt is not sent twice.",
  "缺少或错误的 CSRF 令牌。请刷新页面后再试。": "Missing or invalid CSRF token. Refresh the page and try again.",
  "自动打回已达硬上限，任务已交给人工。当前令牌已失效。": "Automatic send-backs have reached the hard limit; the task is handed to a human. The current token is revoked.",
  "至少需要提供一个要修改的字段（title、description 或 acceptanceCriteria）。": "Provide at least one field to change (title, description, or acceptanceCriteria).",
  "请传入当前运行节点 expectedRunId 以防止并发误操作。": "Pass the current run's expectedRunId to prevent concurrent mistakes.",
  "请先把这个 Paseo 会话关联到任务，再单独派发。关联本身不会发送提示。": "Link this Paseo session to the task before dispatching separately. Linking itself sends no prompt.",
  "请选择一个项目。": "Select a project.",
  "默认项目不能删除。": "The default project cannot be deleted.",
  "请求来源和 Folio 不是同一个地址。": "The request origin is not the same address as Folio.",
  "评论不存在。": "Comment not found.",
  "该附件存于旧存储后端，当前不可访问。": "This attachment is on the old storage backend and is currently inaccessible.",
  "还有未完成的阶段，不能验收。": "There are unfinished stages; the task cannot be accepted yet.",
  "这个令牌不能代过纯人工阶段。": "This token cannot approve purely human stages.",
  "这个阶段当前没有可通过的运行。": "This stage has no run that can be approved.",
  "这个阶段运行不能再交付。": "This stage run can no longer be delivered.",
  "这次运行已经不是当前阶段。": "This run is no longer in the current stage.",
  "这次运行已经结束。": "This run has already ended.",
  "这条任务对这个会话已有尚未结束的派发，没有再次发送。": "This task already has an unfinished dispatch to this session; nothing was sent again.",
  "这条关联已经存在。": "This link already exists.",
  "关联方向无效；只有阻塞关联支持反向添加。": "Invalid link direction. Only blocking links can be added in reverse.",
  "无效的流程状态。": "Invalid workflow state.",
  "这条连接不是实时的。请先测试并开始观察，Folio 不会凭空填写代理状态，也不会发送。": "This connection is not live. Test it and start watching first; Folio will not invent agent state or send anything.",
  "连接不存在。": "Connection not found.",
  "链接里不能有控制字符。": "Links cannot contain control characters.",
  "重置原因须为不超过 4000 字符的文字。": "The reset reason must be text of at most 4000 characters.",
  "阶段不存在。": "Stage not found.",
  "阶段位置必须从 0 连续编号。": "Stage positions must be numbered consecutively from 0.",
  "阶段太多。": "Too many stages.",
  "阶段运行不存在。": "Stage run not found.",
  "阶段格式不对。": "Invalid stage format.",
  "阶段类型只能是 agent、human_only 或 delay。": "Stage kind can only be agent, human_only, or delay.",
  "阶段需要是非空列表。": "Stages must be a non-empty list.",
  "阻塞关联不能成环。": "Blocking links cannot form a cycle.",
  "附件不存在。": "Attachment not found.",
  "附件不能超过 25MB。": "Attachments cannot exceed 25MB.",
  "附件大小不一致。": "The attachment size does not match.",
  "附件存储暂时不可用。": "Attachment storage is temporarily unavailable.",
  "附件存储键无效。": "Invalid attachment storage key.",
  "附件文件不存在。": "The attachment file does not exist.",
  "附件校验失败。": "Attachment validation failed.",
  "附件缺少文件名。": "The attachment is missing a file name.",
  "附件响应头无效。": "Invalid attachment response header.",
  "项目不存在。": "Project not found.",
  "验收只能由人完成。": "Acceptance can only be done by a human.",
  "预设模板没有写上。": "Preset template was not provided.",
  "默认打回目标必须是更早的阶段。": "The default send-back target must be an earlier stage.",
  "默认打回目标必须是阶段位置。": "The default send-back target must be a stage position.",
  "需要先登录。": "Sign in first.",
  "允许阶段 Agent 编辑任务需求正文需要是布尔值。": "Allowing the stage agent to edit the task requirement text must be true or false.",
  "候选模型不能重复。": "Model candidates cannot repeat.",
  "候选模型太多。": "Too many model candidates.",
  "候选模型格式不对。": "Invalid model candidate format.",
  "候选模型需要是列表。": "Model candidates must be a list.",
  "关联类型只能是 relates_to、blocks 或 parent_of。": "Link relation can only be relates_to, blocks, or parent_of.",
  "人工阶段不建 Agent，不能开独立 worktree。": "A human-only stage creates no agent and cannot open an isolated worktree.",
  "最大并行数必须是 0 到 100 的整数。": "Max concurrency must be an integer from 0 to 100.",
  "有流程的任务不能直接改成待验收或完成。": "A workflow task cannot be set directly to awaiting acceptance or done.",
  "有流程的任务请打回具体阶段。": "For a workflow task, send back a specific stage.",
  "现在只有过期快照。请先恢复实时连接，再关联，以免把旧会话当成还在线。": "Only a stale snapshot is available. Restore a live connection before linking, so an old session is not treated as online.",
  "目录里还没有这个会话。请先连上并观察到真实状态，再关联。关联不会发送提示。": "The directory does not have this session yet. Connect and observe its real state before linking. Linking sends no prompt.",
  "要关联的任务不存在。": "The task to link was not found.",
  "解锁阶段必须属于上游任务。": "The unlock stage must belong to the upstream task.",
  "固定时间点必须是带时区的 ISO-8601。": "A fixed point in time must be ISO-8601 with a timezone.",
  "时区只能和每日时刻一起使用。": "The timezone can only be used with a daily time.",
  "时区无效。": "Invalid timezone.",
  "时区需要是合法的 IANA 名称。": "The timezone must be a valid IANA name.",
  "时区需要是文字。": "The timezone must be a string.",
  "暂时读不到分支。": "Could not read branches right now.",
  "暂时读不到这台 Paseo 的目录。": "Could not read this Paseo's directory right now.",
  "模型必须是 provider/model。": "The model must be provider/model.",
  "模型目录宿主机不存在或格式不对。": "The model-catalog host does not exist or has the wrong format.",
  "模型需要是 provider/model。": "The model must be provider/model.",
  "模板没有写上。": "No template was provided.",
  "每日时刻必须是 HH:mm。": "The daily time must be HH:mm.",
  "相对延时必须是 1 到 365 天的整数秒。": "Relative delay must be a whole number of seconds from 1 to 365 days.",
  "打回提示阈值必须是 1 到 20 的整数。": "The send-back guidance threshold must be an integer from 1 to 20.",
  "自动推进需要是布尔值。": "Auto-advance must be true or false.",
  "过期时间需要是 ISO-8601。": "The expiry must be ISO-8601.",
  "最大运行次数需要是正整数。": "Max runs must be a positive integer.",
  "修改时区必须附带 Cron 表达式。": "Changing the timezone requires a Cron expression.",
  "更新时区时需要同时给出 Cron 表达式。": "Updating the timezone requires a Cron expression.",
  "不能同时传 cadence 和顶层 timezone，请把 timezone 放在 cadence 内。": "Do not pass both cadence and a top-level timezone; put timezone inside cadence.",
  "cadence 和 cron 不能同时提交。": "cadence and cron cannot be submitted together.",
  "cadence 需要是 { type: 'cron', expression }。": "cadence must be { type: 'cron', expression }.",
  "cadence.type 只能是 cron。": "cadence.type can only be cron.",
  "cron 需要是字符串。": "cron must be a string.",
  "Cron 表达式不能为空。": "The Cron expression cannot be empty.",
  "Cron 表达式需要是 1 到 200 个字符。": "The Cron expression must be 1 to 200 characters.",
  "Cron 需要是 5 段表达式，或标准 cron（6 段、@daily 这类别名）。": "Cron must be a 5-field expression, or standard cron (6 fields or aliases like @daily).",
  "limit 必须是 1 到 200 的整数。": "limit must be an integer from 1 to 200.",
  "不认识的事件状态。": "Unknown event status.",
  "事件没有写上。": "The event was not written.",
  "事件源不存在。": "Event source not found.",
  "事件源已停用。": "The event source is disabled.",
  "事件需要是 JSON 对象。": "The event must be a JSON object.",
  "标签需要是字符串列表。": "Labels must be a list of strings.",
  "目标项目不存在。": "Target project not found.",
  "路由模板不存在。": "Routing template not found.",
  "路由规则太多。": "Too many routing rules.",
  "路由规则需要是列表。": "Routing rules must be a list.",
  "路由项目不存在。": "Routing project not found.",
  "隔离方式只能是 local 或 worktree。": "Isolation can only be local or worktree.",
  "这个事件源没有配置 Webhook 密钥。": "This event source has no webhook secret configured.",
  "Webhook 签名无效。": "Invalid webhook signature.",
  "Webhook 请求体不能超过 1MB。": "The webhook request body cannot exceed 1MB.",
  "Webhook 请求体不是合法的 JSON。": "The webhook body is not valid JSON.",
  "请求体不是合法的 JSON。": "The request body is not valid JSON.",
  "请求体需要是 JSON 对象。": "The request body must be a JSON object.",
  "请求超时，结果未知，请刷新确认后再操作，避免重复执行": "Request timed out; the result is unknown. Refresh and confirm before acting again to avoid duplicate execution.",
  "JSON 请求体超过大小限制。": "The JSON request body exceeds the size limit.",
  "GitHub 事件缺少仓库名。": "The GitHub event is missing the repository name.",
  "GitHub 事件缺少编号。": "The GitHub event is missing a number.",
  "GitHub 事件需要是 JSON 对象。": "A GitHub event must be a JSON object.",
  "GitHub 评论缺少 issue。": "The GitHub comment is missing an issue.",
  "Jira 事件缺少 issue key。": "The Jira event is missing the issue key.",
  "Jira 事件需要是 JSON 对象。": "A Jira event must be a JSON object.",
  "上传中断。": "Upload interrupted.",
  "multipart 格式不正确。": "Invalid multipart format.",
  "上传部件太多。": "Too many upload parts.",
  "一次只能上传一个附件。": "Only one attachment can be uploaded at a time.",
  "表单字段太多。": "Too many form fields.",
  "表单字段太长。": "A form field is too long.",
  "请用 multipart 字段 file 上传附件。": "Upload the attachment in the multipart field file.",
  "worktree 基线太长。": "The worktree base is too long.",
  "worktree 基线需要是文字。": "The worktree base must be a string.",
  "端点不是合法的 URL。": "The endpoint is not a valid URL.",
  "端点不能为空。": "The endpoint cannot be empty.",
  "只接受 ws:// 或 wss://。": "Only ws:// or wss:// is accepted.",
  "不要把密码写进 URL。": "Do not put the password in the URL.",
  "只连接环回地址上的守护进程。": "Only daemons on loopback addresses are connected.",
  "路径需要以 /ws 结尾。": "The path must end with /ws.",
  "这台机器以外的守护进程请用中继配对链接。": "Daemons on other machines must use a relay pairing link.",
  "配对链接里没有 offer。": "The pairing link has no offer.",
  "配对链接无法解析。": "The pairing link cannot be parsed.",
  "配对链接里的中继地址无效。": "The relay address in the pairing link is invalid.",
  "中继地址无法解析。": "The relay address cannot be parsed.",
  "这条中继连接没有配对钥匙。": "This relay connection has no pairing key.",
  "配对钥匙无法使用。": "The pairing key cannot be used.",
  "中继没有接通。": "The relay did not connect.",
  "连不上这个地址。": "Cannot reach this address.",
  "守护进程拒绝了认证。": "The daemon rejected authentication.",
  "守护进程缺少当前 SDK 需要的能力。": "The daemon lacks a capability required by the current SDK.",
  "连接超时。": "Connection timed out.",
  "连接失败。": "Connection failed.",
  "服务器内部错误。": "Internal server error.",
};

const ERROR_HINT_EN: Record<string, string> = {
  "示例站点口令为 demo-owner。": "The demo passphrase is demo-owner.",
  "请核对口令后重试。": "Check the passphrase and try again.",
  "本机填 WebSocket。其他设备粘贴配对链接。": "For this machine, enter the WebSocket address. For another device, paste the pairing link.",
  "链接里需要有 #offer=。请重新从那台设备复制完整链接。": "The link must contain #offer=. Copy the full link from that device again.",
  "请粘贴完整链接，形如 https://app.paseo.sh/#offer=…。不要只粘贴一半，也不要把钥匙写进普通的 ws:// 地址。": "Paste the full link, like https://app.paseo.sh/#offer=…. Do not paste half of it, and do not put the key in a plain ws:// address.",
  "使用配对链接，或官方的 relay://主机:端口/会话?key=… 形式。": "Use a pairing link, or the official relay://host:port/session?key=… form.",
  "中继端点需要是主机和端口，例如 relay.paseo.sh:443。请在那台设备上重新生成配对链接。": "The relay endpoint must be a host and port, such as relay.paseo.sh:443. Generate a new pairing link on that device.",
  "在那台设备上运行 paseo daemon pair，或在 Paseo 桌面端打开「配对设备」并启用 relay，然后把完整配对链接粘贴到这里。钥匙不会回显。本机守护进程仍用环回地址上的 ws://…/ws。": "Run paseo daemon pair on that device, or open “Pair device” in the Paseo desktop app and enable relay, then paste the full pairing link here. The key is never echoed. The local daemon still uses ws://…/ws on a loopback address.",
  "建议格式是 ws://127.0.0.1:6767/ws。这只是官方文档里的默认值，请改成你本机 Paseo 实际监听的地址。": "The suggested form is ws://127.0.0.1:6767/ws. That is only the default in the official docs; change it to the address your local Paseo actually listens on.",
  "官方 SDK 通过 WebSocket 连接守护进程，路径以 /ws 结尾。": "The official SDK connects to the daemon over WebSocket, with a path ending in /ws.",
  "密码填在单独的密码栏。它只写在服务器的 secrets 文件里，不会回到浏览器。": "Enter the password in the separate password field. It is stored only in the server's secrets file and never returns to the browser.",
  "Folio 不会去连公网或其他机器。请使用 127.0.0.1、localhost 或 ::1。": "Folio does not connect to the public internet or other machines. Use 127.0.0.1, localhost, or ::1.",
  "例如 ws://127.0.0.1:6767/ws。端口以你本机的 Paseo 配置为准，6767 不是已确认的值。": "For example, ws://127.0.0.1:6767/ws. Use the port from your local Paseo configuration; 6767 is not a confirmed value.",
  "重新粘贴那台设备的配对链接。钥匙只写在 secrets 文件里，不会回到浏览器。": "Paste the pairing link from that device again. The key is written only to the secrets file and never returns to the browser.",
  "请重新从那台设备复制完整配对链接。钥匙只留在服务器上，不会回显。": "Copy the full pairing link from that device again. The key stays on the server and is never echoed.",
  "确认那台设备已经启用 relay，并且粘贴的是完整配对链接。链接相当于钥匙，只留在服务器上，不会回显。直连仍然只接受本机环回地址。": "Confirm that device has relay enabled and that you pasted the full pairing link. The link acts as a key, stays on the server, and is never echoed. Direct connections still accept only local loopback addresses.",
  "ws://127.0.0.1:6767/ws 只是官方文档里的建议值，不一定是你本机的配置。先确认 Paseo 守护进程已启动，再把端点改成它实际监听的 WebSocket，路径以 /ws 结尾。": "ws://127.0.0.1:6767/ws is only the value suggested in the official docs and may not match your machine. Confirm the Paseo daemon is running, then change the endpoint to the WebSocket it actually listens on, with a path ending in /ws.",
  "密码只保存在服务器的 secrets 文件里，不会回到浏览器或日志。请核对密码，或确认这个端点是否需要密码。": "The password is stored only in the server's secrets file and never returns to the browser or logs. Check the password, or confirm whether this endpoint needs one.",
  "端点没有在时限内完成握手。请确认地址、端口和 /ws 路径。超时不是取消，也不是任务完成。": "The endpoint did not complete the handshake in time. Check the address, port, and /ws path. A timeout is neither a cancellation nor completion.",
  "超时不代表宿主机没有执行。请刷新确认后再操作，不要立刻重试。": "A timeout does not mean the host did not execute. Refresh and confirm before acting again; do not retry immediately.",
  "目标 Agent 没有通过核验，定时任务没有创建。请确认会话后重试。": "The target Agent was not verified, so no schedule was created. Check the session and try again.",
  "没有更多细节。请核对端点后重试。": "No further details. Check the endpoint and try again.",
};