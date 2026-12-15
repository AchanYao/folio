import { httpError } from "../errors.js";

type NormalizedInboundEvent = {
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

type AdapterResult = NormalizedInboundEvent | { ignored: true; reason: string; deliveryId: string | null };

type EventAdapter = {
  type: string;
  normalize(headers: Headers, rawBody: string, parsedJson: unknown): AdapterResult;
};

const adapters = new Map<string, EventAdapter>();

function registerEventAdapter(adapter: EventAdapter): void {
  adapters.set(adapter.type, adapter);
}

export function getEventAdapter(type: string): EventAdapter {
  return adapters.get(type) ?? genericAdapter;
}

const genericAdapter: EventAdapter = {
  type: "generic",
  normalize(headers, _rawBody, parsedJson) {
    const record = asRecord(parsedJson);
    if (!record) throw httpError(400, "bad_event", "event_route.payload_object");
    const externalKey = requiredText(record.externalKey, "外部键");
    const eventType = requiredText(record.eventType, "事件类型");
    const title = requiredText(record.title, "标题");
    const deliveryHeader = headers.get("x-folio-delivery") ?? headers.get("x-github-delivery");
    return {
      externalKey,
      deliveryId: trimmedOrNull(record.deliveryId) ?? trimmedOrNull(deliveryHeader),
      eventType,
      title,
      body: trimmedOrNull(record.body) ?? "",
      externalUrl: trimmedOrNull(record.externalUrl) ?? "",
      author: trimmedOrNull(record.author) ?? "",
      labels: labelNames(record.labels),
      priority: trimmedOrNull(record.priority) ?? undefined,
      projectId: trimmedOrNull(record.projectId) ?? undefined,
      templateId: trimmedOrNull(record.templateId) ?? undefined,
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
    if (!record) throw httpError(400, "bad_event", "event_route.github_payload_object");
    if (event !== "issues" && event !== "pull_request" && event !== "issue_comment") {
      return { ignored: true, reason: event ? `未处理的 GitHub 事件 ${event}` : "缺少 X-GitHub-Event", deliveryId };
    }
    const repository = asRecord(record.repository);
    const repo = typeof repository?.full_name === "string" ? repository.full_name : "";
    if (!repo) throw httpError(400, "bad_event", "event_route.github_repo_missing");
    if (event === "issue_comment") {
      const issue = asRecord(record.issue);
      const comment = asRecord(record.comment);
      const number = issueNumber(issue?.number);
      if (!issue || number == null) throw httpError(400, "bad_event", "event_route.github_issue_missing");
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
    if (!subject || number == null) throw httpError(400, "bad_event", "event_route.github_number_missing");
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
    if (!record) throw httpError(400, "bad_event", "event_route.jira_payload_object");
    const deliveryId = trimmedOrNull(headers.get("x-atlassian-webhook-identifier"))
      ?? trimmedOrNull(headers.get("x-jira-delivery"))
      ?? trimmedOrNull(headers.get("x-folio-delivery"))
      ?? trimmedOrNull(record.deliveryId);
    const webhookEvent = textOr(record.webhookEvent, "");
    const known = webhookEvent === "jira:issue_created" || webhookEvent === "jira:issue_updated" || webhookEvent === "comment_created";
    if (!known) return { ignored: true, reason: webhookEvent ? `未处理的 Jira 事件 ${webhookEvent}` : "缺少 webhookEvent", deliveryId };
    const issue = asRecord(record.issue);
    const key = textOr(issue?.key, "");
    if (!key) throw httpError(400, "bad_event", "event_route.jira_key_missing");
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
      labels: labelNames(fields?.labels),
      priority: trimmedOrNull(priorityField?.name) ?? trimmedOrNull(fields?.priority) ?? undefined,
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

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requiredText(value: unknown, label: string): string {
  const text = trimmedOrNull(value);
  if (!text) throw httpError(400, "bad_event", "field.required", { label });
  return text;
}

function labelNames(value: unknown): string[] {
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

function issueNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}
