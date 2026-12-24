import { httpError } from "../errors.js";
import type { AdapterResult, EventAdapter, InboundDefaultAction } from "./adapter-types.js";
import { normalizeCheckRun, normalizeCheckSuite, normalizeWorkflowRun } from "./github-ci.js";
import {
  asRecord,
  buildMeta,
  extractPrMeta,
  labelNames,
  lowerOrNull,
  lowerText,
  positiveInt,
  stripRefsHeads,
  textOr,
  trimmedOrNull,
} from "./github-helpers.js";

export { resolveCiScope } from "./github-helpers.js";

const MAX_DIFF_HUNK_CHARS = 800;

export const githubAdapter: EventAdapter = {
  type: "github",
  normalize(headers, _rawBody, parsedJson): AdapterResult {
    const event = (headers.get("x-github-event") ?? "").trim().toLowerCase();
    const deliveryId = trimmedOrNull(headers.get("x-github-delivery"));
    const record = asRecord(parsedJson);
    if (!record) throw httpError(400, "bad_event", "event_route.github_payload_object");

    if (event === "ping") return normalizePing(record, deliveryId);

    if (
      event !== "issues"
      && event !== "pull_request"
      && event !== "issue_comment"
      && event !== "pull_request_review"
      && event !== "pull_request_review_comment"
      && event !== "workflow_run"
      && event !== "check_suite"
      && event !== "check_run"
      && event !== "release"
      && event !== "dependabot_alert"
      && event !== "code_scanning_alert"
    ) {
      return {
        ignored: true,
        reason: event ? `未处理的 GitHub 事件 ${event}` : "缺少 X-GitHub-Event",
        deliveryId,
      };
    }

    const repository = asRecord(record.repository);
    const repo = trimmedOrNull(repository?.full_name);
    if (!repo) throw httpError(400, "bad_event", "event_route.github_repo_missing");
    const repoId = positiveInt(repository?.id);
    const repoHtmlUrl = trimmedOrNull(repository?.html_url) ?? "";
    const sender = asRecord(record.sender);

    switch (event) {
      case "issues":
        return normalizeIssue(record, repo, sender, deliveryId);
      case "pull_request":
        return normalizePullRequest(record, repo, sender, deliveryId);
      case "issue_comment":
        return normalizeIssueComment(record, repo, sender, deliveryId);
      case "pull_request_review":
        return normalizePullRequestReview(record, repo, sender, deliveryId);
      case "pull_request_review_comment":
        return normalizePullRequestReviewComment(record, repo, sender, deliveryId);
      case "workflow_run":
        return normalizeWorkflowRun(record, repo, repoId, sender, deliveryId);
      case "check_suite":
        return normalizeCheckSuite(record, repo, repoId, repoHtmlUrl, sender, deliveryId);
      case "check_run":
        return normalizeCheckRun(record, repo, repoId, repoHtmlUrl, sender, deliveryId);
      case "release":
        return normalizeRelease(record, repo, sender, deliveryId);
      case "dependabot_alert":
        return normalizeDependabotAlert(record, repo, sender, deliveryId);
      case "code_scanning_alert":
        return normalizeCodeScanningAlert(record, repo, sender, deliveryId);
    }
  },
};

function normalizePing(record: Record<string, unknown>, deliveryId: string | null): AdapterResult {
  const repository = asRecord(record.repository);
  const org = asRecord(record.organization);
  const hook = asRecord(record.hook);
  const sender = asRecord(record.sender);
  const scope = trimmedOrNull(repository?.full_name) ?? trimmedOrNull(org?.login) ?? "global";
  const hookId = positiveInt(record.hook_id) ?? positiveInt(hook?.id);
  const zen = trimmedOrNull(record.zen);
  const lines = [
    `Webhook 作用域：${scope}`,
    ...(hookId !== null ? [`Hook ID：${hookId}`] : []),
    ...(zen ? [`Zen：${zen}`] : []),
  ];
  return {
    acknowledged: true,
    eventType: "webhook.ping",
    externalKey: `github:${scope}:ping:${hookId ?? deliveryId ?? "handshake"}`,
    deliveryId,
    title: `GitHub Webhook ping (${scope})`,
    body: lines.join("\n"),
    externalUrl: trimmedOrNull(repository?.html_url) ?? "",
    author: trimmedOrNull(sender?.login) ?? "",
    payload: record,
  };
}

function normalizeIssue(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const issue = asRecord(record.issue);
  const number = positiveInt(issue?.number);
  if (!issue || number === null) throw httpError(400, "bad_event", "event_route.github_number_missing");
  const action = lowerText(record.action, "updated");
  const mapped: { eventType: string; defaultAction: InboundDefaultAction } =
    action === "opened"
      ? { eventType: "issue.opened", defaultAction: "create_or_update" }
      : action === "reopened"
        ? { eventType: "issue.reopened", defaultAction: "create_or_update" }
        : action === "closed"
          ? { eventType: "issue.closed", defaultAction: "comment_only" }
          : action === "deleted"
            ? { eventType: "issue.deleted", defaultAction: "comment_only" }
            : { eventType: "issue.updated", defaultAction: "create_or_update" };
  const authorUser = asRecord(issue.user) ?? sender;
  const author = trimmedOrNull(asRecord(issue.user)?.login) ?? trimmedOrNull(sender?.login) ?? "";
  return {
    externalKey: `github:${repo}#${number}`,
    deliveryId,
    eventType: mapped.eventType,
    defaultAction: mapped.defaultAction,
    title: textOr(issue.title, `GitHub #${number}`),
    body: textOr(issue.body, ""),
    externalUrl: textOr(issue.html_url, ""),
    author,
    labels: labelNames(issue.labels),
    derivedMeta: buildMeta({ repo, event: "issues", action, sender, authorUser }),
    payload: record,
  };
}

function normalizePullRequest(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const pr = asRecord(record.pull_request);
  const number = positiveInt(pr?.number);
  if (!pr || number === null) throw httpError(400, "bad_event", "event_route.github_number_missing");
  const action = lowerText(record.action, "updated");
  const merged = typeof pr.merged === "boolean" ? pr.merged : undefined;
  const draft = typeof pr.draft === "boolean" ? pr.draft : undefined;
  const mapped: { eventType: string; defaultAction: InboundDefaultAction } =
    action === "opened"
      ? { eventType: "mr.opened", defaultAction: "create_or_update" }
      : action === "ready_for_review"
        ? { eventType: "mr.ready_for_review", defaultAction: "create_or_update" }
        : action === "reopened"
          ? { eventType: "mr.reopened", defaultAction: "create_or_update" }
          : action === "converted_to_draft"
            ? { eventType: "mr.converted_to_draft", defaultAction: "comment_only" }
            : action === "closed"
              ? merged === true
                ? { eventType: "mr.merged", defaultAction: "comment_only" }
                : { eventType: "mr.closed", defaultAction: "comment_only" }
              : { eventType: "mr.updated", defaultAction: "create_or_update" };
  const authorUser = asRecord(pr.user) ?? sender;
  const author = trimmedOrNull(asRecord(pr.user)?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const prMeta = extractPrMeta(pr);
  return {
    externalKey: `github:${repo}#${number}`,
    deliveryId,
    eventType: mapped.eventType,
    defaultAction: mapped.defaultAction,
    title: textOr(pr.title, `GitHub #${number}`),
    body: textOr(pr.body, ""),
    externalUrl: textOr(pr.html_url, ""),
    author,
    labels: labelNames(pr.labels),
    derivedMeta: buildMeta({
      repo,
      event: "pull_request",
      action,
      sender,
      authorUser,
      ...prMeta,
      draft,
      merged,
      isPullRequest: true,
    }),
    payload: record,
  };
}

function normalizeIssueComment(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const issue = asRecord(record.issue);
  const comment = asRecord(record.comment);
  const number = positiveInt(issue?.number);
  if (!issue || number === null) throw httpError(400, "bad_event", "event_route.github_issue_missing");
  const action = lowerText(record.action, "created");
  if (action === "deleted") {
    return { ignored: true, reason: "忽略已删除的 GitHub 评论 (issue_comment.deleted)", deliveryId };
  }
  const commentUser = asRecord(comment?.user);
  const authorUser = commentUser ?? sender;
  const author = trimmedOrNull(commentUser?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const isPullRequest = Boolean(asRecord(issue.pull_request));
  return {
    externalKey: `github:${repo}#${number}`,
    deliveryId,
    eventType: "issue.commented",
    defaultAction: "create_or_update",
    title: textOr(issue.title, `GitHub #${number}`),
    body: textOr(comment?.body, ""),
    externalUrl: trimmedOrNull(comment?.html_url) ?? textOr(issue.html_url, ""),
    author,
    labels: labelNames(issue.labels),
    derivedMeta: buildMeta({
      repo,
      event: "issue_comment",
      action,
      sender,
      authorUser,
      isPullRequest,
    }),
    payload: record,
  };
}

function normalizePullRequestReview(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const pr = asRecord(record.pull_request);
  const prNumber = positiveInt(pr?.number);
  if (!pr || prNumber === null) throw httpError(400, "bad_event", "event_route.github_pr_missing");
  const review = asRecord(record.review);
  if (!review) throw httpError(400, "bad_event", "event_route.github_review_missing");

  const action = lowerText(record.action, "");
  const reviewState = lowerText(review.state, "");
  const reviewBody = textOr(review.body, "").trim();

  let eventType: string;
  let defaultAction: InboundDefaultAction = "comment_only";
  if (action === "submitted") {
    if (reviewState === "changes_requested") {
      eventType = "mr.review_changes_requested";
      defaultAction = "create_or_update";
    } else if (reviewState === "approved") {
      eventType = "mr.review_approved";
    } else if (reviewState === "commented") {
      if (!reviewBody) {
        return { ignored: true, reason: "忽略空正文 PR 评审 (pull_request_review.commented)", deliveryId };
      }
      eventType = "mr.review_commented";
    } else {
      eventType = "mr.review_submitted";
    }
  } else if (action === "dismissed") {
    eventType = "mr.review_dismissed";
  } else if (action === "edited") {
    eventType = "mr.review_edited";
  } else {
    return {
      ignored: true,
      reason: `忽略未处理的 PR 评审动作 (pull_request_review.${action || "unknown"})`,
      deliveryId,
    };
  }

  const reviewUser = asRecord(review.user);
  const authorUser = reviewUser ?? sender;
  const author = trimmedOrNull(reviewUser?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const reviewUrl = trimmedOrNull(review.html_url);
  const prMeta = extractPrMeta(pr);
  const sha = trimmedOrNull(review.commit_id) ?? prMeta.sha;
  const lines = [
    `评审状态：${reviewState || action}`,
    ...(reviewBody ? [reviewBody] : []),
    ...(reviewUrl ? [`链接：${reviewUrl}`] : []),
  ];
  return {
    externalKey: `github:${repo}#${prNumber}`,
    deliveryId,
    eventType,
    defaultAction,
    title: textOr(pr.title, `GitHub #${prNumber}`),
    body: lines.join("\n"),
    externalUrl: reviewUrl ?? textOr(pr.html_url, ""),
    author,
    labels: labelNames(pr.labels),
    derivedMeta: buildMeta({
      repo,
      event: "pull_request_review",
      action,
      sender,
      authorUser,
      ...prMeta,
      sha,
      isPullRequest: true,
    }),
    payload: record,
  };
}

function normalizePullRequestReviewComment(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const pr = asRecord(record.pull_request);
  const prNumber = positiveInt(pr?.number);
  if (!pr || prNumber === null) throw httpError(400, "bad_event", "event_route.github_pr_missing");
  const comment = asRecord(record.comment);
  if (!comment) throw httpError(400, "bad_event", "event_route.github_comment_missing");

  const action = lowerText(record.action, "");
  let eventType: string;
  if (action === "created") eventType = "mr.review_comment";
  else if (action === "edited") eventType = "mr.review_comment_edited";
  else if (action === "deleted") {
    return { ignored: true, reason: "忽略已删除的 PR 行级评论 (pull_request_review_comment.deleted)", deliveryId };
  } else {
    return {
      ignored: true,
      reason: `忽略未处理的 PR 行级评论动作 (pull_request_review_comment.${action || "unknown"})`,
      deliveryId,
    };
  }

  const commentUser = asRecord(comment.user);
  const authorUser = commentUser ?? sender;
  const author = trimmedOrNull(commentUser?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const filePath = trimmedOrNull(comment.path);
  const line = positiveInt(comment.line) ?? positiveInt(comment.original_line);
  const commentUrl = trimmedOrNull(comment.html_url);
  const commentBody = textOr(comment.body, "").trim();
  const rawHunk = trimmedOrNull(comment.diff_hunk);
  const boundedHunk = rawHunk
    ? rawHunk.length > MAX_DIFF_HUNK_CHARS
      ? `${rawHunk.slice(0, MAX_DIFF_HUNK_CHARS)}…`
      : rawHunk
    : null;
  const location = filePath ? (line !== null ? `${filePath}:${line}` : filePath) : null;
  const lines = [
    ...(location ? [`位置：${location}`] : []),
    ...(commentBody ? [commentBody] : []),
    ...(commentUrl ? [`链接：${commentUrl}`] : []),
    ...(boundedHunk ? ["```diff", boundedHunk, "```"] : []),
  ];
  const prMeta = extractPrMeta(pr);
  const sha = trimmedOrNull(comment.commit_id) ?? prMeta.sha;
  return {
    externalKey: `github:${repo}#${prNumber}`,
    deliveryId,
    eventType,
    defaultAction: "comment_only",
    title: textOr(pr.title, `GitHub #${prNumber}`),
    body: lines.join("\n"),
    externalUrl: commentUrl ?? textOr(pr.html_url, ""),
    author,
    labels: labelNames(pr.labels),
    derivedMeta: buildMeta({
      repo,
      event: "pull_request_review_comment",
      action,
      sender,
      authorUser,
      ...prMeta,
      sha,
      isPullRequest: true,
    }),
    payload: record,
  };
}

function normalizeRelease(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const release = asRecord(record.release);
  const releaseId = positiveInt(release?.id);
  const tagName = trimmedOrNull(release?.tag_name);
  if (!release || (releaseId === null && tagName === null)) {
    throw httpError(400, "bad_event", "event_route.github_release_missing");
  }

  const action = lowerText(record.action, "");
  const draft = typeof release.draft === "boolean" ? release.draft : undefined;
  const prerelease = typeof release.prerelease === "boolean" ? release.prerelease : undefined;
  if (draft === true) {
    return { ignored: true, reason: `忽略草稿发版事件 (release.${action || "draft"})`, deliveryId };
  }

  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (action === "published") {
    eventType = prerelease === true ? "release.prereleased" : "release.published";
    defaultAction = "ignore";
  } else if (action === "edited") {
    eventType = "release.edited";
    defaultAction = "comment_only";
  } else if (action === "unpublished") {
    eventType = "release.unpublished";
    defaultAction = "comment_only";
  } else if (action === "deleted") {
    eventType = "release.deleted";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略发版动作 (release.${action || "unknown"})`, deliveryId };
  }

  const releaseAuthor = asRecord(release.author);
  const authorUser = releaseAuthor ?? sender;
  const author = trimmedOrNull(releaseAuthor?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const releaseKey = releaseId !== null ? String(releaseId) : tagName!;
  const targetBranch = stripRefsHeads(trimmedOrNull(release.target_commitish));
  return {
    externalKey: `github:${repo}:release:${releaseKey}`,
    deliveryId,
    eventType,
    defaultAction,
    title: trimmedOrNull(release.name) ?? (tagName ? `Release ${tagName}` : `Release #${releaseKey}`),
    body: textOr(release.body, ""),
    externalUrl: trimmedOrNull(release.html_url) ?? "",
    author,
    labels: [],
    derivedMeta: buildMeta({
      repo,
      event: "release",
      action,
      sender,
      authorUser,
      branch: targetBranch ?? undefined,
      draft,
    }),
    payload: record,
  };
}

function normalizeDependabotAlert(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const alert = asRecord(record.alert);
  const alertNumber = positiveInt(alert?.number);
  if (!alert || alertNumber === null) throw httpError(400, "bad_event", "event_route.github_alert_missing");

  const action = lowerText(record.action, "");
  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (action === "created") {
    eventType = "security.dependabot_opened";
    defaultAction = "create_or_update";
  } else if (action === "reopened" || action === "auto_reopened" || action === "reintroduced") {
    eventType = "security.dependabot_reopened";
    defaultAction = "create_or_update";
  } else if (action === "fixed") {
    eventType = "security.dependabot_fixed";
    defaultAction = "comment_only";
  } else if (action === "dismissed" || action === "auto_dismissed" || action === "withdrawn") {
    eventType = "security.dependabot_dismissed";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略未处理的 Dependabot 告警动作 (dependabot_alert.${action || "unknown"})`, deliveryId };
  }

  const advisory = asRecord(alert.security_advisory);
  const vulnerability = asRecord(alert.security_vulnerability);
  const dependency = asRecord(alert.dependency);
  const pkg = asRecord(dependency?.package) ?? asRecord(vulnerability?.package);
  const severity = lowerOrNull(trimmedOrNull(advisory?.severity) ?? trimmedOrNull(vulnerability?.severity));
  const pkgName = trimmedOrNull(pkg?.name);
  const ecosystem = trimmedOrNull(pkg?.ecosystem);
  const manifestPath = trimmedOrNull(dependency?.manifest_path);
  const ghsaId = trimmedOrNull(advisory?.ghsa_id);
  const cveId = trimmedOrNull(advisory?.cve_id);
  const summary = trimmedOrNull(advisory?.summary);
  const htmlUrl = trimmedOrNull(alert.html_url) ?? "";
  const author = trimmedOrNull(sender?.login) ?? "dependabot[bot]";

  const bodyLines = [
    `仓库：${repo}`,
    `告警：Dependabot #${alertNumber} (${action})`,
    ...(severity ? [`严重级别：${severity}`] : []),
    ...(pkgName ? [`依赖包：${ecosystem ? `${ecosystem}/${pkgName}` : pkgName}`] : []),
    ...(manifestPath ? [`清单文件：${manifestPath}`] : []),
    ...(ghsaId || cveId ? [`编号：${[ghsaId, cveId].filter(Boolean).join(" / ")}`] : []),
    ...(summary ? [`说明：${summary}`] : []),
    ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
  ];

  return {
    externalKey: `github:${repo}:dependabot:${alertNumber}`,
    deliveryId,
    eventType,
    defaultAction,
    title: summary ?? (pkgName ? `Dependabot alert #${alertNumber}: ${pkgName}` : `Dependabot alert #${alertNumber}`),
    body: bodyLines.join("\n"),
    externalUrl: htmlUrl,
    author,
    labels: [],
    priority: severity ?? undefined,
    derivedMeta: buildMeta({
      repo,
      event: "dependabot_alert",
      action,
      sender,
      authorUser: sender,
      authorFallbackLogin: author,
      severity: severity ?? undefined,
    }),
    payload: record,
  };
}

function normalizeCodeScanningAlert(
  record: Record<string, unknown>,
  repo: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const alert = asRecord(record.alert);
  const alertNumber = positiveInt(alert?.number);
  if (!alert || alertNumber === null) throw httpError(400, "bad_event", "event_route.github_alert_missing");

  const action = lowerText(record.action, "");
  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (action === "created") {
    eventType = "security.code_scanning_opened";
    defaultAction = "create_or_update";
  } else if (action === "reopened" || action === "reopened_by_user") {
    eventType = "security.code_scanning_reopened";
    defaultAction = "create_or_update";
  } else if (action === "fixed") {
    eventType = "security.code_scanning_fixed";
    defaultAction = "comment_only";
  } else if (action === "closed_by_user") {
    eventType = "security.code_scanning_dismissed";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略未处理的代码扫描告警动作 (code_scanning_alert.${action || "unknown"})`, deliveryId };
  }

  const tool = asRecord(alert.tool);
  const rule = asRecord(alert.rule);
  const instance = asRecord(alert.most_recent_instance);
  const location = asRecord(instance?.location);
  const severity = lowerOrNull(trimmedOrNull(rule?.security_severity_level) ?? trimmedOrNull(rule?.severity));
  const ref = trimmedOrNull(record.ref) ?? trimmedOrNull(instance?.ref);
  const branch = stripRefsHeads(ref);
  const sha = trimmedOrNull(record.commit_oid) ?? trimmedOrNull(instance?.commit_sha);
  const toolName = trimmedOrNull(tool?.name);
  const ruleId = trimmedOrNull(rule?.id);
  const ruleDesc = trimmedOrNull(rule?.description);
  const filePath = trimmedOrNull(location?.path);
  const htmlUrl = trimmedOrNull(alert.html_url) ?? "";
  const author = trimmedOrNull(sender?.login) ?? toolName ?? "";

  const bodyLines = [
    ...(action === "fixed"
      ? [`告警 #${alertNumber} 在引用 ${ref ?? branch ?? "unknown"} 上已标记修复；仅代表该分支/引用状态，不推断全仓已恢复。`]
      : []),
    `仓库：${repo}`,
    `告警：Code Scanning #${alertNumber} (${action})`,
    ...(toolName ? [`工具：${toolName}`] : []),
    ...(ruleId ? [`规则：${ruleId}`] : []),
    ...(severity ? [`严重级别：${severity}`] : []),
    ...(branch ? [`分支：${branch}`] : ref ? [`引用：${ref}`] : []),
    ...(sha ? [`提交：${sha}`] : []),
    ...(filePath ? [`文件：${filePath}`] : []),
    ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
  ];

  return {
    externalKey: `github:${repo}:code_scanning:${alertNumber}`,
    deliveryId,
    eventType,
    defaultAction,
    title: ruleDesc ?? (ruleId ? `Code scanning #${alertNumber}: ${ruleId}` : `Code scanning alert #${alertNumber}`),
    body: bodyLines.join("\n"),
    externalUrl: htmlUrl,
    author,
    labels: [],
    priority: severity ?? undefined,
    derivedMeta: buildMeta({
      repo,
      event: "code_scanning_alert",
      action,
      sender,
      authorUser: sender,
      sha: sha ?? undefined,
      branch: branch ?? undefined,
      severity: severity ?? undefined,
    }),
    payload: record,
  };
}
