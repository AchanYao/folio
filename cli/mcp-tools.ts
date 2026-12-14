
export type ToolEnv = { base: string; token: string; fetchImpl?: typeof fetch };

const discoveredServerTools = new Map<string, Set<string>>();
const toolDiscovery = new Map<string, "remote" | "legacy">();

export async function discoverTools(env: ToolEnv): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
  const legacy = tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
  const runToken = env.token.startsWith("folio_run_");
  try {
    const body = await api(env, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }) as { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> } };
    const listed = body.result?.tools;
    if (Array.isArray(listed) && listed.length > 0 && listed.every((tool) => typeof tool?.name === "string")) {
      discoveredServerTools.set(env.token, new Set(listed.map((tool) => tool.name)));
      toolDiscovery.set(env.token, "remote");
      return listed;
    }
  } catch {
    discoveredServerTools.delete(env.token);
    if (runToken) throw new Error("阶段工具目录暂时不可用。");
    toolDiscovery.set(env.token, "legacy");
    return legacy;
  }
  discoveredServerTools.delete(env.token);
  if (runToken) throw new Error("阶段工具目录暂时不可用。");
  toolDiscovery.set(env.token, "legacy");
  return legacy;
}

export function toolEnvFromProcess(source: NodeJS.ProcessEnv = process.env): ToolEnv {
  return {
    base: (source.FOLIO_BASE_URL || source.DESK_URL || "http://127.0.0.1:47321").replace(/\/$/, ""),
    token: source.FOLIO_TOKEN || source.DESK_TOKEN || "",
  };
}

export const tools = [
  {
    name: "list_my_tasks",
    description: "从旧版 REST 接口列出当前令牌可见的任务。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "post_progress",
    description: "为任务记下进度和下一步。不会把任务标成完成。",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        note: { type: "string" },
        nextAction: { type: "string" },
      },
      required: ["taskId", "note"],
    },
  },
  {
    name: "add_artifact",
    description: "为任务加上产物链接。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, label: { type: "string" }, href: { type: "string" } },
      required: ["taskId", "label", "href"],
    },
  },
  {
    name: "submit_for_review",
    description: "把无流程任务提交给人验收。这不是完成。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, note: { type: "string" } },
      required: ["taskId"],
    },
  },
] as const;

export const extendedTools = [
  { name: "get_task_context", description: "读取任务上下文。省略 mode 返回不超过 48 KiB 的默认视图，含省略与续读信息；mode=stage 精简首读；mode=full 返回未收缩视图，历史仍为最近 20 条、每段最多 200 UTF-16 单元的预览。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, mode: { type: "string", enum: ["stage", "full"] }, runId: { type: "string", description: "首读运行 id，默认当前运行" } }, required: ["taskId"] } },
  { name: "get_task_comments", description: "按 id 读取评论原文，或分页读取更早的评论。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, commentId: { type: "string" }, limit: { type: "number" }, beforeId: { type: "string" }, full: { type: "boolean" } } } },
  { name: "get_stage_runs", description: "按 id 读取阶段运行原文，或分页读取更早的运行。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, runId: { type: "string" }, limit: { type: "number" }, beforeId: { type: "string" }, full: { type: "boolean" } } } },
  { name: "get_linked_task", description: "读取一跳关联任务，不展开二跳。省略 mode 为有界视图；mode=full 为未收缩的一跳视图。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, linkedTaskId: { type: "string" }, mode: { type: "string", enum: ["full"] } }, required: ["linkedTaskId"] } },
  { name: "add_comment", description: "给任务追加评论。用于记录代码定位、日志证据、技术方案与实现细节。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, body: { type: "string", description: "评论正文。用于记录代码定位、日志证据、技术方案与实现细节。" } }, required: ["body"] } },
  { name: "deliver_stage", description: "声明本阶段交付。末段允许自动完成时由流程引擎结单；不会把纯人工阶段标成完成，除非令牌被授权。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, stageRunId: { type: "string" }, summary: { type: "string" } } } },
  { name: "wait_for_task_events", description: "暂停当前代理阶段，直到列出的任务事件全部发生。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, reason: { type: "string" }, conditions: { type: "array", items: { type: "object", properties: { targetTaskId: { type: "string" }, targetStageId: { type: "string" }, eventType: { type: "string" } }, required: ["targetTaskId", "eventType"] } } }, required: ["conditions"] } },
  { name: "spawn_child_tasks", description: "在当前项目创建子任务。阶段令牌仅在阶段允许时可用。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, tasks: { type: "array", items: { type: "object", properties: { title: { type: "string" }, templateId: { type: "string" }, waitForCompletion: { type: "boolean" } }, required: ["title"] } } }, required: ["tasks"] } },
  { name: "list_task_events", description: "按序号增量读取任务事件。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, types: { type: "string" }, afterSeq: { type: "number" }, limit: { type: "number" } } } },
  { name: "cancel_stage_wait", description: "取消阶段等待并继续当前阶段。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, expectedRunId: { type: ["string", "null"] } }, required: ["taskId", "expectedRunId"] } },
  { name: "get_inbox", description: "读取收件箱。仅 admin 令牌。", inputSchema: { type: "object", properties: {} } },
  { name: "list_projects", description: "列出项目。仅 admin 令牌。", inputSchema: { type: "object", properties: {} } },
  { name: "create_project", description: "创建项目。仅 admin 令牌。", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "update_project", description: "更新项目。仅 admin 令牌。", inputSchema: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] } },
  { name: "list_templates", description: "列出流程模板。仅 admin 令牌。", inputSchema: { type: "object", properties: {} } },
  { name: "reset_reject_count", description: "清零任务打回次数，不恢复已挂起的流程。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, reason: { type: "string" } }, required: ["taskId"] } },
  { name: "create_template", description: "创建流程模板。仅 admin 令牌。", inputSchema: { type: "object", properties: { name: { type: "string" }, maxRejects: { type: "number", description: "打回提示阈值，硬上限为其两倍" }, rejectLimitPrompt: { type: ["string", "null"], description: "超限引导提示词，留空或 null 使用内置英文引导" }, catalogConnectionId: { type: "string", description: "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null" }, stages: { type: "array" }, archiveAgentOnStageDeliver: { type: "boolean", description: "阶段交付后归档 Agent，默认关闭" }, archiveWorkspaceOnWorkflowComplete: { type: "boolean", description: "流程完成或直接关闭后归档专属 Workspace，默认关闭；两项同开时仅正常完成须先确认末段 Agent 归档" }, reuseStageAgent: { type: "boolean", description: "优先复用同阶段 Agent，默认关闭" } }, required: ["name", "stages"] } },
  { name: "update_template", description: "更新流程模板。仅 admin 令牌。省略 migrateTasks 或传 true 时，保存后迁移仍绑定该模板且未关闭、未完成的任务；传 false 则只改模板，仅影响之后绑定的新任务。", inputSchema: { type: "object", properties: { id: { type: "string" }, maxRejects: { type: "number", description: "打回提示阈值，硬上限为其两倍。migrateTasks 为 false 时仅影响新任务；省略或为 true 时随迁移写入仍绑定的任务" }, rejectLimitPrompt: { type: ["string", "null"], description: "超限引导提示词，省略保留，空白或 null 恢复内置英文引导。migrateTasks 为 false 时仅影响新任务；省略或为 true 时随迁移写入仍绑定的任务" }, catalogConnectionId: { type: "string", description: "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null" }, archiveAgentOnStageDeliver: { type: "boolean", description: "阶段交付后归档 Agent，省略不变" }, archiveWorkspaceOnWorkflowComplete: { type: "boolean", description: "流程完成或直接关闭后归档专属 Workspace，省略不变；两项同开时仅正常完成须先确认末段 Agent 归档" }, reuseStageAgent: { type: "boolean", description: "优先复用同阶段 Agent，省略不变" }, migrateTasks: { type: "boolean", description: "保存后是否迁移仍绑定该模板、未关闭且未完成的任务。省略默认 true" } }, required: ["id"] } },
  { name: "delete_template", description: "删除流程模板。仅 admin 令牌。id 与 templateId 至少填一个。", inputSchema: { type: "object", properties: { id: { type: "string", description: "模板 id" }, templateId: { type: "string", description: "模板 id，与 id 同义" } } } },
  { name: "list_tasks", description: "按条件列出任务。仅 admin 令牌。", inputSchema: { type: "object", properties: { projectId: { type: "string" }, status: { type: "string" }, q: { type: "string" }, priority: { type: "string", description: "任务优先级筛选：urgent、high、medium、low 或 none。省略或空字符串表示全部" } } } },
  { name: "create_task", description: "创建任务，启动时才绑定模板。仅 admin 令牌。任务说明与验收标准面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码定位、日志证据、技术方案与实现细节写入 add_comment。", inputSchema: { type: "object", properties: { projectId: { type: "string", description: "项目。省略、null 或空白时归入默认项目（初始名 folio-task）；显式传入不存在的项目会拒绝" }, title: { type: "string" }, description: { type: "string", description: "说明，0 到 20000 字。面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。" }, acceptanceCriteria: { type: "string", description: "验收标准，0 到 4000 字。面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。" }, templateId: { type: ["string", "null"] }, autoStart: { type: "boolean" }, priority: { type: "string", description: "任务优先级：urgent、high、medium、low 或 none。省略为 none" } }, required: ["title"] } },
  { name: "update_task", description: "更新任务。未绑定时可修改模板偏好。仅 admin 令牌。任务说明与验收标准面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码定位、日志证据、技术方案与实现细节写入 add_comment。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, description: { type: "string", description: "说明，0 到 20000 字。面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。" }, acceptanceCriteria: { type: "string", description: "验收标准，0 到 4000 字。面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。" }, templateId: { type: ["string", "null"] }, priority: { type: "string", description: "任务优先级：urgent、high、medium、low 或 none" } }, required: ["taskId"] } },
  { name: "close_task", description: "关闭任务但不标记完成。若开启 Workspace 自动归档，按完成时相同规则异步归档合规的专属 Workspace，可能一并收起 Agent 与终端；结果见任务活动记录。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, reason: { type: "string" }, expectedRunId: { type: ["string", "null"], description: "有流程任务必传，无运行时传 null" } }, required: ["taskId", "reason"] } },
  { name: "start_workflow", description: "绑定并启动任务流程。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, templateId: { type: "string" } }, required: ["taskId"] } },
  { name: "patch_task_workflow", description: "修改已绑定任务的后续流程或模型。仅 admin，或开启了后续阶段权限的当前阶段令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, ops: { type: "array" }, reason: { type: "string" }, expectedStageId: { type: ["string", "null"] }, expectedRunId: { type: ["string", "null"] } }, required: ["ops", "reason", "expectedStageId", "expectedRunId"] } },
  { name: "approve_stage", description: "通过当前阶段。纯人工阶段需要令牌授权。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, stageId: { type: "string" }, summary: { type: "string" }, expectedRunId: { type: ["string", "null"] } }, required: ["taskId", "stageId", "expectedRunId"] } },
  { name: "reject_stage", description: "打回阶段。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, stageId: { type: "string" }, reason: { type: "string" }, expectedRunId: { type: ["string", "null"] } }, required: ["taskId", "stageId", "reason", "expectedRunId"] } },
  { name: "link_tasks", description: "关联两张任务。仅 admin 令牌。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, targetTaskId: { type: "string" }, relation: { type: "string" } }, required: ["taskId", "targetTaskId", "relation"] } },
  { name: "list_connections", description: "列出 Paseo 连接，不包含密码。仅 admin 令牌。", inputSchema: { type: "object", properties: {} } },
  { name: "ingest_external_event", description: "投递一条标准化外部事件。仅 admin 令牌。", inputSchema: { type: "object", properties: { externalKey: { type: "string" }, eventType: { type: "string" }, title: { type: "string" } }, required: ["externalKey", "eventType", "title"] } },
  { name: "list_external_events", description: "查看最近的外部事件。仅 admin 令牌。", inputSchema: { type: "object", properties: { sourceId: { type: "string" }, status: { type: "string" }, limit: { type: "number" } } } },
  { name: "preview_task_template_migration", description: "只读预览统一 Workflow Patch 迁移、阶段差异与跳过原因。仅 admin 令牌。不要传 scope。", inputSchema: { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] } },
  { name: "migrate_task_template", description: "按预览令牌确认统一 Patch 迁移。仅 admin 令牌。预览过期或不可迁移时拒绝。不要传 scope。", inputSchema: { type: "object", properties: { taskId: { type: "string" }, planToken: { type: "string" } }, required: ["taskId", "planToken"] } },
] as const;

export async function callTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  if (!env.token) throw new Error("缺少 FOLIO_TOKEN 或 DESK_TOKEN。");
  if (name === "mark_done" || name === "accept_task") {
    throw new Error("代理不能把任务标成完成。");
  }
  if (env.token.startsWith("folio_run_")) return forwardMcpTool(name, args, env);
  if (name === "list_my_tasks") return JSON.stringify(await api(env, "GET", "/api/agent/v1/tasks"), null, 2);
  if (name === "post_progress") {
    return JSON.stringify(
      await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/progress`, {
        note: need(args.note),
        nextAction: args.nextAction,
      }),
      null,
      2,
    );
  }
  if (name === "submit_for_review") {
    return JSON.stringify(
      await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/submit`, { note: args.note ?? "提交验收。" }),
      null,
      2,
    );
  }
  if (name === "add_artifact") return callDeskRecord(args, env);
  return forwardMcpTool(name, args, env);
}

async function callDeskRecord(args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  const legacy = toolDiscovery.get(env.token) === "legacy";
  if (!legacy) {
    try {
      return await forwardMcpTool("add_artifact", args, env);
    } catch (error) {
      if (!taskId || !mcpNotExecuted(error)) throw error;
    }
  } else if (!taskId) {
    throw new Error("参数不完整。");
  }
  return JSON.stringify(await api(env, "POST", `/api/agent/v1/tasks/${taskId}/artifacts`, {
    label: args.label,
    href: args.href,
  }), null, 2);
}

async function forwardMcpTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  const body = await api(env, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  }) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "调用失败");
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(text || "调用失败");
  return text;
}

async function api(env: ToolEnv, method: string, pathname: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await (env.fetchImpl ?? fetch)(`${env.base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${env.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw httpFailure(error instanceof Error ? error.message : "网络错误", 0);
  }
  const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!response.ok) throw httpFailure(data.error?.message ?? `HTTP ${response.status}`, response.status);
  return data;
}

function httpFailure(message: string, status: number): Error {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

function mcpNotExecuted(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = error.status;
  return status === 404 || status === 501;
}

function need(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("参数不完整。");
  return value.trim();
}

