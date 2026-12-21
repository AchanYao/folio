import type { ErrorCatalog } from "./types.js";

/** Errors for records shared by the human API, the agent API and the MCP tools. */
export const commonErrors = {
  "task.not_found": { zh: "任务不存在。", en: "Task not found." },
  "project.not_found": { zh: "项目不存在。", en: "Project not found." },
  "template.not_found": { zh: "流程模板不存在。", en: "Workflow template not found." },
  "template.no_stages_default": { zh: "流程模板没有阶段，不能设为默认。", en: "The workflow template has no stages and cannot be set as default." },
  "connection.not_found": { zh: "连接不存在。", en: "Connection not found." },
  "stage_run.not_found": { zh: "阶段运行不存在。", en: "Stage run not found." },
  "event.source_not_found": { zh: "事件源不存在。", en: "Event source not found." },
  "event.unknown_status": { zh: "不认识的事件状态。", en: "Unknown event status." },
  "link.not_found": { zh: "关联不存在。", en: "Link not found." },
  "link.self": { zh: "任务不能关联自己。", en: "A task cannot link to itself." },
  "link.target_missing": { zh: "要关联的任务不存在。", en: "The task to link was not found." },
  "link.duplicate": { zh: "这条关联已经存在。", en: "This link already exists." },
  "link.cycle": { zh: "阻塞关联不能成环。", en: "Blocking links cannot form a cycle." },
  "link.parent_cycle": { zh: "父子关联不能形成循环引用。", en: "Parent/child links cannot form a cycle." },
  "link.bad_direction": { zh: "关联方向无效；只有阻塞和父子关联支持反向添加。", en: "Invalid link direction. Only blocking and parent/child links can be added in reverse." },
  "link.unlock_requires_blocking": { zh: "只有阻塞关联可以指定解锁阶段。", en: "Only blocking links can specify an unlock stage." },
  "link.bad_href_control": { zh: "链接里不能有控制字符。", en: "Links cannot contain control characters." },
  "link.bad_href_scheme": { zh: "只接受 http(s) 链接，或本机路径。", en: "Only http(s) links or local paths are accepted." },
  "paseo.unreachable": { zh: "与 Paseo 通信中断，恢复查证前不能执行此操作。", en: "Communication with Paseo is down; this action is unavailable until verification recovers." },
  "paseo.directory_unavailable": { zh: "暂时读不到这台 Paseo 的目录。", en: "Could not read this Paseo's directory right now." },
} as const satisfies ErrorCatalog;
