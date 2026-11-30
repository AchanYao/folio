import { HttpError } from "../errors.js";

export type NormalizedInboundEvent = {
  externalKey: string;
  deliveryId: string | null;
  eventType: string;
  title: string;
  body: string;
  externalUrl: string;
  author: string;
  labels: string[];
  projectId?: string;
  templateId?: string;
  autoStart?: boolean;
  priority?: string;
  payload: unknown;
};

export type AdapterResult = NormalizedInboundEvent | { ignored: true; reason: string; deliveryId: string | null };

export type EventAdapter = {
  type: string;
  normalize(headers: Headers, rawBody: string, parsedJson: unknown): AdapterResult;
};

const adapters = new Map<string, EventAdapter>();

export function registerEventAdapter(adapter: EventAdapter): void {
  adapters.set(adapter.type, adapter);
}

export function getEventAdapter(type: string): EventAdapter {
  return adapters.get(type) ?? genericAdapter;
}

const genericAdapter: EventAdapter = {
  type: "generic",
  normalize(headers, _rawBody, parsedJson) {
    const record = asRecord(parsedJson);
    if (!record) throw new HttpError(400, "bad_event", "事件需要是 JSON 对象。");
    const externalKey = requiredText(record.externalKey, "外部键");
    const eventType = requiredText(record.eventType, "事件类型");
    const title = requiredText(record.title, "标题");
    const deliveryHeader = headers.get("x-folio-delivery") ?? headers.get("x-github-delivery");
    return {
      externalKey,
      deliveryId: optionalText(record.deliveryId) ?? optionalText(deliveryHeader),
      eventType,
      title,
      body: optionalText(record.body) ?? "",
      externalUrl: optionalText(record.externalUrl) ?? "",
      author: optionalText(record.author) ?? "",
      labels: stringList(record.labels),
      priority: optionalText(record.priority) ?? undefined,
      projectId: optionalText(record.projectId) ?? undefined,
      templateId: optionalText(record.templateId) ?? undefined,
      autoStart: typeof record.autoStart === "boolean" ? record.autoStart : undefined,
      payload: record.payload ?? record,
    };
  },
};

const githubAdapter: EventAdapter = {
  type: "github",
  normalize(headers, _rawBody, parsedJson) {
    const event = headers.get("x-github-event") ?? "";
    const deliveryId = headers.get("x-github-delivery");
    const record = asRecord(parsedJson);
    if (!record) throw new HttpError(400, "bad_event", "GitHub 事件需要是 JSON 对象。");
    if (event !== "issues" && event !== "pull_request" && event !== "issue_comment") {
      return { ignored: true, reason: event ? `未处理的 GitHub 事件 ${event}` : "缺少 X-GitHub-Event", deliveryId };
    }
    const repository = asRecord(record.repository);
    const repo = typeof repository?.full_name === "string" ? repository.full_name : "";
    if (!repo) throw new HttpError(400, "bad_event", "GitHub 事件缺少仓库名。");
    if (event === "issue_comment") {
      const issue = asRecord(record.issue);
      const comment = asRecord(record.comment);
      const number = issueNumber(issue?.number);
      if (!issue || number == null) throw new HttpError(400, "bad_event", "GitHub 评论缺少 issue。");
      const user = asRecord(comment?.user);
      return {
        externalKey: `github:${repo}#${number}`,
        deliveryId,
        eventType: "issue.commented",
        title: textOr(issue.title, `GitHub #${number}`),
        body: textOr(comment?.body, ""),
        externalUrl: textOr(issue.html_url, ""),
        author: textOr(user?.login, ""),
        labels: labelNames(issue.labels),
        payload: record,
      };
    }
    const subject = asRecord(event === "pull_request" ? record.pull_request : record.issue);
    const number = issueNumber(subject?.number);
    if (!subject || number == null) throw new HttpError(400, "bad_event", "GitHub 事件缺少编号。");
    const action = textOr(record.action, "updated");
    const user = asRecord(subject.user);
    const eventType = event === "pull_request"
      ? action === "opened" ? "mr.opened" : "mr.updated"
      : action === "opened" ? "issue.opened" : "issue.updated";
    return {
      externalKey: `github:${repo}#${number}`,
      deliveryId,
      eventType,
      title: textOr(subject.title, `GitHub #${number}`),
      body: textOr(subject.body, ""),
      externalUrl: textOr(subject.html_url, ""),
      author: textOr(user?.login, ""),
      labels: labelNames(subject.labels),
      payload: record,
    };
  },
};

const jiraAdapter: EventAdapter = {
  type: "jira",
  normalize(headers, _rawBody, parsedJson) {
    const record = asRecord(parsedJson);
    if (!record) throw new HttpError(400, "bad_event", "Jira 事件需要是 JSON 对象。");
    const deliveryId = optionalText(headers.get("x-atlassian-webhook-identifier"))
      ?? optionalText(headers.get("x-jira-delivery"))
      ?? optionalText(headers.get("x-folio-delivery"))
      ?? optionalText(record.deliveryId);
    const webhookEvent = textOr(record.webhookEvent, "");
    const known = webhookEvent === "jira:issue_created" || webhookEvent === "jira:issue_updated" || webhookEvent === "comment_created";
    if (!known) return { ignored: true, reason: webhookEvent ? `未处理的 Jira 事件 ${webhookEvent}` : "缺少 webhookEvent", deliveryId };
    const issue = asRecord(record.issue);
    const key = textOr(issue?.key, "");
    if (!key) throw new HttpError(400, "bad_event", "Jira 事件缺少 issue key。");
    const fields = asRecord(issue?.fields);
    const priorityField = asRecord(fields?.priority);
    const comment = asRecord(record.comment);
    const authorRecord = asRecord(comment?.author) ?? asRecord(record.user);
    const eventType = webhookEvent === "jira:issue_created"
      ? "issue.opened"
      : webhookEvent === "comment_created"
        ? "issue.commented"
        : "issue.updated";
    const description = fields?.description;
    return {
      externalKey: `jira:${key}`,
      deliveryId,
      eventType,
      title: textOr(fields?.summary, key),
      body: webhookEvent === "comment_created" ? textOr(comment?.body, "") : typeof description === "string" ? description : "",
      externalUrl: textOr(issue?.self, ""),
      author: textOr(authorRecord?.displayName, ""),
      labels: stringList(fields?.labels),
      priority: optionalText(priorityField?.name) ?? optionalText(fields?.priority) ?? undefined,
      payload: record,
    };
  },
};

registerEventAdapter(genericAdapter);
registerEventAdapter(githubAdapter);
registerEventAdapter(jiraAdapter);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requiredText(value: unknown, label: string): string {
  const text = optionalText(value);
  if (!text) throw new HttpError(400, "bad_event", `${label}不能为空。`);
  return text;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) labels.push(item.trim());
    else if (item && typeof item === "object" && "name" in item && typeof item.name === "string" && item.name.trim()) {
      labels.push(item.name.trim());
    }
  }
  return labels;
}

function labelNames(value: unknown): string[] {
  return stringList(value);
}

function issueNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}
