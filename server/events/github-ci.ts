import { httpError } from "../errors.js";
import type { AdapterResult, InboundDefaultAction } from "./adapter-types.js";
import {
  asRecord,
  buildMeta,
  CI_FAILURE_CONCLUSIONS,
  firstLine,
  lowerText,
  positiveInt,
  resolveCiScope,
  stripRefsHeads,
  trimmedOrNull,
} from "./github-helpers.js";

export function normalizeWorkflowRun(
  record: Record<string, unknown>,
  repo: string,
  repoId: number | null,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const run = asRecord(record.workflow_run);
  const runId = positiveInt(run?.id);
  if (!run || runId === null) throw httpError(400, "bad_event", "event_route.github_workflow_run_missing");

  const action = lowerText(record.action, "");
  if (action !== "completed") {
    return { ignored: true, reason: `忽略未完成的工作流事件 (workflow_run.${action || "unknown"})`, deliveryId };
  }
  const conclusion = lowerText(run.conclusion, "");
  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (CI_FAILURE_CONCLUSIONS.has(conclusion)) {
    eventType = "ci.workflow_failed";
    defaultAction = "create_or_update";
  } else if (conclusion === "success") {
    eventType = "ci.workflow_succeeded";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略工作流结论 (workflow_run.${conclusion || "none"})`, deliveryId };
  }

  const wfId = positiveInt(run.workflow_id);
  const wfName = trimmedOrNull(run.name) ?? trimmedOrNull(asRecord(record.workflow)?.name);
  const wfKey = wfId !== null ? String(wfId) : (wfName ?? `run-${runId}`);
  const headBranch = stripRefsHeads(trimmedOrNull(run.head_branch));
  const headSha = trimmedOrNull(run.head_sha);
  const scope = resolveCiScope({
    repo,
    repoId,
    pullRequests: run.pull_requests,
    headBranch,
    hasHeadRepoField: Object.hasOwn(run, "head_repository"),
    headRepo: asRecord(run.head_repository),
    headSha,
    entityId: runId,
  });

  const actor = asRecord(run.actor);
  const triggeringActor = asRecord(run.triggering_actor);
  const authorUser = actor ?? triggeringActor ?? sender;
  const author = trimmedOrNull(actor?.login) ?? trimmedOrNull(triggeringActor?.login) ?? trimmedOrNull(sender?.login) ?? "";
  const shortSha = headSha ? headSha.slice(0, 7) : null;
  const headCommit = asRecord(run.head_commit);
  const commitFirstLine = firstLine(trimmedOrNull(headCommit?.message));
  const runNumber = positiveInt(run.run_number);
  const runAttempt = positiveInt(run.run_attempt);
  const htmlUrl = trimmedOrNull(run.html_url) ?? "";
  const label = wfName ?? `workflow #${wfKey}`;
  const runTag = runNumber !== null
    ? (runAttempt !== null ? `#${runNumber} (attempt ${runAttempt})` : `#${runNumber}`)
    : `run ${runId}`;

  const bodyLines = conclusion === "success"
    ? [
      `提交 ${shortSha ?? headSha ?? "unknown"}（运行 ${runTag}）已通过；仅陈述本次提交运行结果，不代表分支最新故障已恢复。`,
      `仓库：${repo}`,
      `工作流：${label}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(commitFirstLine ? [`提交说明：${commitFirstLine}`] : []),
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ]
    : [
      `仓库：${repo}`,
      `工作流：${label}`,
      `结论：${conclusion}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(commitFirstLine ? [`提交说明：${commitFirstLine}`] : []),
      `运行：${runTag}`,
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ];

  return {
    externalKey: `github:${repo}:workflow:${wfKey}:${scope}`,
    deliveryId,
    eventType,
    defaultAction,
    title: `[CI] ${label} ${conclusion} (${headBranch ?? shortSha ?? scope})`,
    body: bodyLines.join("\n"),
    externalUrl: htmlUrl,
    author,
    labels: [],
    derivedMeta: buildMeta({
      repo,
      event: "workflow_run",
      action,
      sender,
      authorUser,
      sha: headSha ?? undefined,
      branch: headBranch ?? undefined,
      headBranch: headBranch ?? undefined,
      conclusion,
      workflow: wfName ?? undefined,
      workflowId: wfId ?? undefined,
    }),
    payload: record,
  };
}

export function normalizeCheckSuite(
  record: Record<string, unknown>,
  repo: string,
  repoId: number | null,
  repoHtmlUrl: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const suite = asRecord(record.check_suite);
  const suiteId = positiveInt(suite?.id);
  if (!suite || suiteId === null) throw httpError(400, "bad_event", "event_route.github_check_suite_missing");

  const action = lowerText(record.action, "");
  if (action !== "completed") {
    return { ignored: true, reason: `忽略未完成的检查套件事件 (check_suite.${action || "unknown"})`, deliveryId };
  }
  const conclusion = lowerText(suite.conclusion, "");
  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (CI_FAILURE_CONCLUSIONS.has(conclusion)) {
    eventType = "ci.check_suite_failed";
    defaultAction = "ignore";
  } else if (conclusion === "success") {
    eventType = "ci.check_suite_succeeded";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略检查套件结论 (check_suite.${conclusion || "none"})`, deliveryId };
  }

  const app = asRecord(suite.app);
  const appId = positiveInt(app?.id);
  const appSlug = trimmedOrNull(app?.slug);
  const appKey = appId !== null ? String(appId) : (appSlug ?? `suite-${suiteId}`);
  const headBranch = stripRefsHeads(trimmedOrNull(suite.head_branch));
  const headSha = trimmedOrNull(suite.head_sha);
  const scope = resolveCiScope({
    repo,
    repoId,
    pullRequests: suite.pull_requests,
    headBranch,
    hasHeadRepoField: Object.hasOwn(suite, "head_repository"),
    headRepo: asRecord(suite.head_repository),
    headSha,
    entityId: suiteId,
  });

  const author = trimmedOrNull(sender?.login) ?? appSlug ?? "";
  const shortSha = headSha ? headSha.slice(0, 7) : null;
  const htmlUrl = trimmedOrNull(suite.html_url) ?? (headSha && repoHtmlUrl ? `${repoHtmlUrl}/commit/${headSha}` : repoHtmlUrl);
  const appLabel = appSlug ?? trimmedOrNull(app?.name) ?? appKey;
  const bodyLines = conclusion === "success"
    ? [
      `提交 ${shortSha ?? headSha ?? "unknown"}（Check Suite #${suiteId}）已通过；仅陈述本次提交检查结果，不代表分支最新状态已恢复。`,
      `仓库：${repo}`,
      `检查应用：${appLabel}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ]
    : [
      `仓库：${repo}`,
      `检查应用：${appLabel}`,
      `结论：${conclusion}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ];

  return {
    externalKey: `github:${repo}:check_suite:${appKey}:${scope}`,
    deliveryId,
    eventType,
    defaultAction,
    title: `[Check Suite] ${appLabel} ${conclusion} (${headBranch ?? shortSha ?? scope})`,
    body: bodyLines.join("\n"),
    externalUrl: htmlUrl,
    author,
    labels: [],
    derivedMeta: buildMeta({
      repo,
      event: "check_suite",
      action,
      sender,
      authorUser: sender,
      sha: headSha ?? undefined,
      branch: headBranch ?? undefined,
      headBranch: headBranch ?? undefined,
      conclusion,
      appSlug: appSlug ?? undefined,
      appId: appId ?? undefined,
    }),
    payload: record,
  };
}

export function normalizeCheckRun(
  record: Record<string, unknown>,
  repo: string,
  repoId: number | null,
  repoHtmlUrl: string,
  sender: Record<string, unknown> | null,
  deliveryId: string | null,
): AdapterResult {
  const run = asRecord(record.check_run);
  const runId = positiveInt(run?.id);
  if (!run || runId === null) throw httpError(400, "bad_event", "event_route.github_check_run_missing");

  const action = lowerText(record.action, "");
  if (action !== "completed") {
    return { ignored: true, reason: `忽略未完成的检查运行事件 (check_run.${action || "unknown"})`, deliveryId };
  }
  const conclusion = lowerText(run.conclusion, "");
  let eventType: string;
  let defaultAction: InboundDefaultAction;
  if (CI_FAILURE_CONCLUSIONS.has(conclusion)) {
    eventType = "ci.check_run_failed";
    defaultAction = "ignore";
  } else if (conclusion === "success") {
    eventType = "ci.check_run_succeeded";
    defaultAction = "comment_only";
  } else {
    return { ignored: true, reason: `忽略检查运行结论 (check_run.${conclusion || "none"})`, deliveryId };
  }

  const nestedSuite = asRecord(run.check_suite);
  const app = asRecord(run.app) ?? asRecord(nestedSuite?.app);
  const appId = positiveInt(app?.id);
  const appSlug = trimmedOrNull(app?.slug);
  const appKey = appId !== null ? String(appId) : (appSlug ?? `run-${runId}`);
  const checkName = trimmedOrNull(run.name) ?? `run-${runId}`;
  const headBranch = stripRefsHeads(trimmedOrNull(run.head_branch) ?? trimmedOrNull(nestedSuite?.head_branch));
  const headSha = trimmedOrNull(run.head_sha) ?? trimmedOrNull(nestedSuite?.head_sha);
  const pullRequests = Array.isArray(run.pull_requests) && run.pull_requests.length > 0
    ? run.pull_requests
    : nestedSuite?.pull_requests;
  const hasHeadRepoField = Object.hasOwn(run, "head_repository") || Boolean(nestedSuite && Object.hasOwn(nestedSuite, "head_repository"));
  const headRepo = Object.hasOwn(run, "head_repository")
    ? asRecord(run.head_repository)
    : asRecord(nestedSuite?.head_repository);
  const scope = resolveCiScope({
    repo,
    repoId,
    pullRequests,
    headBranch,
    hasHeadRepoField,
    headRepo,
    headSha,
    entityId: runId,
  });

  const author = trimmedOrNull(sender?.login) ?? appSlug ?? "";
  const shortSha = headSha ? headSha.slice(0, 7) : null;
  const htmlUrl = trimmedOrNull(run.html_url) ?? trimmedOrNull(run.details_url) ?? (headSha && repoHtmlUrl ? `${repoHtmlUrl}/commit/${headSha}` : repoHtmlUrl);
  const outputSummary = trimmedOrNull(asRecord(run.output)?.title) ?? trimmedOrNull(asRecord(run.output)?.summary);
  const bodyLines = conclusion === "success"
    ? [
      `提交 ${shortSha ?? headSha ?? "unknown"}（Check Run ${checkName} #${runId}）已通过；仅陈述本次提交检查结果，不代表分支最新状态已恢复。`,
      `仓库：${repo}`,
      `检查项：${checkName}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ]
    : [
      `仓库：${repo}`,
      `检查项：${checkName}`,
      ...(appSlug ? [`检查应用：${appSlug}`] : []),
      `结论：${conclusion}`,
      ...(headBranch ? [`分支：${headBranch}`] : []),
      ...(headSha ? [`提交：${headSha}`] : []),
      ...(outputSummary ? [`摘要：${outputSummary.slice(0, 500)}`] : []),
      ...(htmlUrl ? [`链接：${htmlUrl}`] : []),
    ];

  return {
    externalKey: `github:${repo}:check_run:${appKey}:${checkName}:${scope}`,
    deliveryId,
    eventType,
    defaultAction,
    title: `[Check] ${checkName} ${conclusion} (${headBranch ?? shortSha ?? scope})`,
    body: bodyLines.join("\n"),
    externalUrl: htmlUrl,
    author,
    labels: [],
    derivedMeta: buildMeta({
      repo,
      event: "check_run",
      action,
      sender,
      authorUser: sender,
      sha: headSha ?? undefined,
      branch: headBranch ?? undefined,
      headBranch: headBranch ?? undefined,
      conclusion,
      appSlug: appSlug ?? undefined,
      appId: appId ?? undefined,
    }),
    payload: record,
  };
}
