import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { getEventAdapter } from "../server/events/adapters.js";
import { resolveCiScope } from "../server/events/github.js";
import { parseRoutingRules, ruleMatches } from "../server/events/rules.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function sign(secret: string, raw: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

async function setupGithubHook(options?: { routingRules?: object[]; autoStart?: boolean }) {
  const session = new FakeSession();
  const desk = await boot({ session });
  cleanups.push(async () => {
    await desk.close();
    await cleanup(desk.root);
  });
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  const projectId = ((await (await desk.app.request("http://localhost/api/projects", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "GitHub 仓库", defaultConnectionId: connectionId, defaultCwd: "/work/repo" }),
  }))).json()) as { project: { id: string } }).project.id;
  const templateId = ((await (await desk.app.request("http://localhost/api/templates", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: "人工模板",
      catalogConnectionId: connectionId,
      stages: [{ position: 0, name: "人工", kind: "human_only", autoAdvance: false, promptTemplate: "看" }],
    }),
  }))).json()) as { template: { id: string } }).template.id;

  const secret = ["gh", "hook", "test", "secret"].join("-");
  const srcRes = await desk.app.request("http://localhost/api/event-sources", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: "GitHub Repo",
      sourceType: "github",
      webhookSecret: secret,
      defaultProjectId: projectId,
      defaultTemplateId: templateId,
      autoStart: options?.autoStart ?? true,
      routingRules: options?.routingRules ?? [],
    }),
  }));
  expect(srcRes.status).toBe(201);
  const sourceId = ((await srcRes.json()) as { source: { id: string } }).source.id;

  async function deliver(event: string, deliveryId: string, payload: unknown, opts?: { signature?: string }) {
    const raw = JSON.stringify(payload);
    return desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(event ? { "x-github-event": event } : {}),
        ...(deliveryId ? { "x-github-delivery": deliveryId } : {}),
        "x-hub-signature-256": opts?.signature ?? sign(secret, raw),
      },
      body: raw,
    });
  }

  return { desk, auth, session, projectId, templateId, sourceId, secret, deliver };
}

describe("GitHub native 12-event webhook adapter & routing", () => {
  it("acknowledges repo and org ping with 200 OK, error null, dedup, and strict signature check", async () => {
    const f = await setupGithubHook();

    const badSig = await f.deliver("ping", "ping-bad", { zen: "Keep it simple." }, { signature: "sha256=deadbeef" });
    expect(badSig.status).toBe(401);

    const repoPing = await f.deliver("ping", "ping-repo-1", {
      zen: "Design for failure.",
      hook_id: 123456,
      repository: { full_name: "acme/folio", html_url: "https://github.com/acme/folio" },
      sender: { login: "alice", type: "User" },
    });
    expect(repoPing.status).toBe(200);
    const repoBody = await repoPing.json() as { status: string; task: unknown; event: { eventType: string; error: string | null; startStatus: string | null; runSummary: { outcome: string; summaryText: string } } };
    expect(repoBody.status).toBe("processed");
    expect(repoBody.task).toBeNull();
    expect(repoBody.event.eventType).toBe("webhook.ping");
    expect(repoBody.event.error).toBeNull();
    expect(repoBody.event.startStatus).toBeNull();
    expect(repoBody.event.runSummary.outcome).toBe("acknowledged");
    expect(repoBody.event.runSummary.summaryText).toContain("Webhook 握手校验通过");

    // Dedup replay of ping
    const replay = await f.deliver("ping", "ping-repo-1", { zen: "Design for failure." });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { status: string }).status).toBe("deduplicated");

    // Org-level ping without repository
    const orgPing = await f.deliver("ping", "ping-org-1", {
      zen: "Org level.",
      hook_id: 1001,
      organization: { login: "acme-org" },
      sender: { login: "alice" },
    });
    expect(orgPing.status).toBe(200);
    const orgBody = await orgPing.json() as { status: string; event: { externalKey: string; error: string | null } };
    expect(orgBody.status).toBe("processed");
    expect(orgBody.event.externalKey).toBe("github:acme-org:ping:1001");
    expect(orgBody.event.error).toBeNull();

    expect(f.desk.store.tasks.listTasks({})).toHaveLength(0);
  });

  it("ignores noisy or unsupported events with error: null and keeps conservative defaults for unconfigured sources", async () => {
    const f = await setupGithubHook({ autoStart: true });

    // Unsupported event -> ignored with error: null
    const push = await f.deliver("push", "del-push-1", { repository: { full_name: "acme/folio" } });
    expect(push.status).toBe(200);
    const pushBody = await push.json() as { status: string; event: { error: string | null; title: string; runSummary: { outcome: string; summaryText: string } } };
    expect(pushBody.status).toBe("ignored");
    expect(pushBody.event.error).toBeNull();
    expect(pushBody.event.title).toContain("push");
    expect(pushBody.event.runSummary.summaryText).toContain("push");

    // Conservative defaults: informational / recovery / check_suite / release events do NOT create tasks on legacy unconfigured source!
    const safePayloads: Array<[string, string, Record<string, unknown>]> = [
      ["issues", "d-ic", { action: "closed", repository: { full_name: "acme/folio" }, issue: { number: 1, title: "Closed" } }],
      ["pull_request", "d-prm", { action: "closed", repository: { full_name: "acme/folio" }, pull_request: { number: 2, title: "Merged", merged: true } }],
      ["pull_request", "d-prc", { action: "closed", repository: { full_name: "acme/folio" }, pull_request: { number: 3, title: "Closed PR", merged: false } }],
      ["pull_request", "d-prd", { action: "converted_to_draft", repository: { full_name: "acme/folio" }, pull_request: { number: 4, title: "Draft", draft: true } }],
      ["pull_request_review", "d-rev-app", { action: "submitted", repository: { full_name: "acme/folio" }, pull_request: { number: 5, title: "PR" }, review: { state: "approved", body: "LGTM" } }],
      ["pull_request_review", "d-rev-empty", { action: "submitted", repository: { full_name: "acme/folio" }, pull_request: { number: 5, title: "PR" }, review: { state: "commented", body: "   " } }],
      ["pull_request_review_comment", "d-rc", { action: "created", repository: { full_name: "acme/folio" }, pull_request: { number: 5, title: "PR" }, comment: { path: "a.ts", line: 10, body: "nit" } }],
      ["workflow_run", "d-wf-q", { action: "queued", repository: { full_name: "acme/folio" }, workflow_run: { id: 10, name: "CI", conclusion: null } }],
      ["workflow_run", "d-wf-can", { action: "completed", repository: { full_name: "acme/folio" }, workflow_run: { id: 11, name: "CI", conclusion: "cancelled" } }],
      ["workflow_run", "d-wf-ok", { action: "completed", repository: { full_name: "acme/folio" }, workflow_run: { id: 12, name: "CI", conclusion: "success", head_branch: "main", head_sha: "abc1234" } }],
      ["check_suite", "d-cs-f", { action: "completed", repository: { full_name: "acme/folio" }, check_suite: { id: 20, conclusion: "failure", head_branch: "main", head_sha: "abc", app: { id: 1, slug: "github-actions" } } }],
      ["check_run", "d-cr-f", { action: "completed", repository: { full_name: "acme/folio" }, check_run: { id: 30, name: "test", conclusion: "failure", head_sha: "abc", app: { id: 1, slug: "github-actions" } } }],
      ["release", "d-rel-pub", { action: "published", repository: { full_name: "acme/folio" }, release: { id: 40, tag_name: "v1.0.0", draft: false, prerelease: false } }],
      ["release", "d-rel-draft", { action: "deleted", repository: { full_name: "acme/folio" }, release: { id: 41, tag_name: "v1.0.1", draft: true } }],
      ["release", "d-rel-rel", { action: "released", repository: { full_name: "acme/folio" }, release: { id: 40, tag_name: "v1.0.0", draft: false } }],
      ["dependabot_alert", "d-dep-fix", { action: "fixed", repository: { full_name: "acme/folio" }, alert: { number: 50 } }],
      ["code_scanning_alert", "d-csa-app", { action: "appeared_in_branch", repository: { full_name: "acme/folio" }, alert: { number: 60 } }],
    ];
    for (const [ev, del, payload] of safePayloads) {
      const res = await f.deliver(ev, del, payload);
      expect(res.status, `${ev}:${del}`).toBe(200);
      const body = await res.json() as { status: string; task: unknown; event: { error: string | null } };
      expect(body.status, `${ev}:${del}`).toBe("ignored");
      expect(body.task, `${ev}:${del}`).toBeNull();
      expect(body.event.error, `${ev}:${del}`).toBeNull();
    }
    expect(f.desk.store.tasks.listTasks({})).toHaveLength(0);
  });

  it("handles workflow_run failures, consecutive branch folding, terminal release, and non-recovery success comments", async () => {
    const f = await setupGithubHook({ autoStart: false });
    const baseRun = {
      repository: { id: 100, full_name: "acme/folio" },
      sender: { login: "alice", type: "User" },
    };

    // Failure 1 creates task
    const fail1 = await f.deliver("workflow_run", "wf-1", {
      ...baseRun,
      action: "completed",
      workflow_run: {
        id: 501,
        workflow_id: 99,
        name: "CI",
        conclusion: "timed_out",
        head_branch: "main",
        head_sha: "1111111aaaaaaa",
        head_repository: { id: 100, full_name: "acme/folio" },
        head_commit: { message: "fix: flaky test\n\nmore details" },
        run_number: 42,
        run_attempt: 1,
        html_url: "https://github.com/acme/folio/actions/runs/501",
        actor: { login: "bob", type: "User" },
        pull_requests: [],
      },
    });
    expect(fail1.status).toBe(200);
    const body1 = await fail1.json() as { status: string; task: { id: string; description: string; externalRef: string } };
    expect(body1.status).toBe("processed");
    expect(body1.task.externalRef).toBe("github:github:acme/folio:workflow:99:branch:main");
    expect(body1.task.description).toContain("acme/folio");
    expect(body1.task.description).toContain("CI");
    expect(body1.task.description).toContain("timed_out");
    expect(body1.task.description).toContain("fix: flaky test");
    expect(body1.task.description).toContain("https://github.com/acme/folio/actions/runs/501");

    // Failure 2 on same active branch folds into same task
    const fail2 = await f.deliver("workflow_run", "wf-2", {
      ...baseRun,
      action: "completed",
      workflow_run: {
        id: 502,
        workflow_id: 99,
        name: "CI",
        conclusion: "startup_failure",
        head_branch: "main",
        head_sha: "2222222bbbbbbb",
        head_repository: { id: 100, full_name: "acme/folio" },
        run_number: 43,
        html_url: "https://github.com/acme/folio/actions/runs/502",
        pull_requests: [],
      },
    });
    expect(((await fail2.json()) as { task: { id: string } }).task.id).toBe(body1.task.id);

    // Out-of-order success appends factual SHA-only comment without closing or claiming recovery
    const ok = await f.deliver("workflow_run", "wf-3", {
      ...baseRun,
      action: "completed",
      workflow_run: {
        id: 503,
        workflow_id: 99,
        name: "CI",
        conclusion: "success",
        head_branch: "main",
        head_sha: "1111111aaaaaaa",
        head_repository: { id: 100, full_name: "acme/folio" },
        run_number: 42,
        run_attempt: 2,
        html_url: "https://github.com/acme/folio/actions/runs/503",
        pull_requests: [],
      },
    });
    expect(ok.status).toBe(200);
    const comments = f.desk.store.collaboration.listComments(body1.task.id);
    expect(comments.at(-1)?.body).toContain("1111111");
    expect(comments.at(-1)?.body).toContain("不代表分支最新故障已恢复");
    expect(f.desk.store.tasks.getTask(body1.task.id)?.status).toBe("backlog");

    // Mark task done -> new CI failure creates fresh task!
    f.desk.store.tasks.updateTask(body1.task.id, { status: "done", completed_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    const fail3 = await f.deliver("workflow_run", "wf-4", {
      ...baseRun,
      action: "completed",
      workflow_run: {
        id: 504,
        workflow_id: 99,
        name: "CI",
        conclusion: "action_required",
        head_branch: "main",
        head_sha: "3333333ccccccc",
        head_repository: { id: 100, full_name: "acme/folio" },
        run_number: 44,
        html_url: "https://github.com/acme/folio/actions/runs/504",
        pull_requests: [],
      },
    });
    const body3 = await fail3.json() as { task: { id: string } };
    expect(body3.task.id).not.toBe(body1.task.id);
  });

  it("implements deterministic 4-step resolveCiScope for PR verification, fork isolation, null head_repository, and SHA/run fallbacks", () => {
    // 1. Single PR verified by base.repo.id
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [{ number: 12, base: { repo: { id: 100, full_name: "acme/folio" } } }],
      headBranch: "feat/x", hasHeadRepoField: false, headRepo: null, headSha: "aaa", entityId: 9,
    })).toBe("pr:12");

    // 1b. Single PR verified by exact pr.url (must NOT match pr/10 when pr.number is 1)
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [{ number: 1, url: "https://api.github.com/repos/acme/folio/pulls/1" }],
      headBranch: "feat/x", hasHeadRepoField: false, headRepo: null, headSha: "aaa", entityId: 9,
    })).toBe("pr:1");
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [{ number: 1, url: "https://api.github.com/repos/acme/folio/pulls/10" }],
      headBranch: "feat/x", hasHeadRepoField: false, headRepo: null, headSha: "aaa", entityId: 9,
    })).toBe("branch:feat/x");

    // 1c. Multiple PRs -> must NOT pick index 0
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [
        { number: 12, base: { repo: { id: 100 } } },
        { number: 13, base: { repo: { id: 100 } } },
      ],
      headBranch: "release", hasHeadRepoField: false, headRepo: null, headSha: "aaa", entityId: 9,
    })).toBe("branch:release");

    // 1d. Unverified foreign PR -> skipped
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [{ number: 5, base: { repo: { id: 999, full_name: "other/repo" } } }],
      headBranch: "main", hasHeadRepoField: true, headRepo: { id: 999, full_name: "other/repo" }, headSha: "aaa", entityId: 9,
    })).toBe("branch:fork:999:main");

    // 2. Explicitly null head_repository -> skips bare branch, falls back to SHA!
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [],
      headBranch: "main", hasHeadRepoField: true, headRepo: null, headSha: "deadbeef", entityId: 9,
    })).toBe("sha:deadbeef");

    // 3. Fork check with empty pull_requests and empty head_branch -> SHA fallback
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [],
      headBranch: null, hasHeadRepoField: false, headRepo: null, headSha: "cafebabe", entityId: 9,
    })).toBe("sha:cafebabe");

    // 4. Missing head_sha -> run ID fallback
    expect(resolveCiScope({
      repo: "acme/folio", repoId: 100,
      pullRequests: [],
      headBranch: null, hasHeadRepoField: false, headRepo: null, headSha: null, entityId: 777,
    })).toBe("run:777");
  });

  it("handles PR reviews, review comments (with bounded diff_hunk), check_suite/check_run, releases, and security alerts without overriding task priority", async () => {
    const adapter = getEventAdapter("github");

    // PR review edited on an approved review must be mr.review_edited, never mr.review_approved!
    const edited = adapter.normalize(new Headers({ "x-github-event": "pull_request_review" }), "", {
      action: "edited",
      repository: { full_name: "acme/folio" },
      pull_request: { number: 7, title: "Refactor", draft: false, merged: false, head: { ref: "refs/heads/feat/a", sha: "abc" }, base: { ref: "main" } },
      review: { state: "APPROVED", body: "edited note", user: { login: "alice", type: "User" } },
      sender: { login: "alice", type: "User" },
    });
    expect("eventType" in edited && edited.eventType).toBe("mr.review_edited");

    // Review comment truncates diff_hunk to <= 800 chars + ellipsis
    const rc = adapter.normalize(new Headers({ "x-github-event": "pull_request_review_comment" }), "", {
      action: "created",
      repository: { full_name: "acme/folio" },
      pull_request: { number: 7, title: "Refactor" },
      comment: {
        path: "src/app.ts",
        original_line: 42,
        body: "Fix edge case",
        html_url: "https://github.com/acme/folio/pull/7#discussion_r1",
        diff_hunk: `+${"x".repeat(1200)}`,
        user: { login: "reviewer" },
      },
    });
    if ("ignored" in rc || "acknowledged" in rc) throw new Error("expected normalized");
    expect(rc.eventType).toBe("mr.review_comment");
    expect(rc.body).toContain("src/app.ts:42");
    expect(rc.body).toContain("…");
    expect(rc.body.length).toBeLessThan(1050);

    // check_run reads nested check_suite.head_branch and uses unique entity fallback when app is missing
    const cr = adapter.normalize(new Headers({ "x-github-event": "check_run" }), "", {
      action: "completed",
      repository: { id: 1, full_name: "acme/folio" },
      check_run: {
        id: 888,
        name: "lint",
        conclusion: "failure",
        head_sha: "sha1",
        check_suite: { head_branch: "feat/check" },
      },
    });
    if ("ignored" in cr || "acknowledged" in cr) throw new Error("expected normalized");
    expect(cr.externalKey).toBe("github:acme/folio:check_run:run-888:lint:branch:feat/check");
    expect(cr.derivedMeta?.branch).toBe("feat/check");

    // Third-party check_suite & release enabled by explicit routing rule + security alerts keep task.priority === "none"
    const f = await setupGithubHook({
      autoStart: false,
      routingRules: [
        { match: { eventTypes: ["ci.check_suite_failed"], payloadEquals: { "folio.appSlug": "vercel" } }, action: "create_or_update" },
        { match: { eventTypes: ["release.published"] }, action: "create_or_update" },
        { match: { eventTypes: ["security.dependabot_opened", "security.code_scanning_opened"], priorities: ["critical", "high"] }, action: "create_or_update" },
      ],
    });

    const thirdParty = await f.deliver("check_suite", "cs-vercel", {
      action: "completed",
      repository: { id: 1, full_name: "acme/folio" },
      check_suite: { id: 90, conclusion: "failure", head_branch: "main", head_sha: "abc", app: { id: 55, slug: "vercel" } },
    });
    expect(((await thirdParty.json()) as { status: string; task: { id: string } | null }).task?.id).toBeTruthy();

    const rel = await f.deliver("release", "rel-1", {
      action: "published",
      repository: { full_name: "acme/folio" },
      release: { id: 321, tag_name: "v2.0.0", name: "v2.0.0", draft: false, prerelease: false, target_commitish: "main" },
    });
    const relBody = await rel.json() as { status: string; task: { externalRef: string } };
    expect(relBody.status).toBe("processed");
    expect(relBody.task.externalRef).toBe("github:github:acme/folio:release:321");

    const dep = await f.deliver("dependabot_alert", "dep-1", {
      action: "created",
      repository: { full_name: "acme/folio" },
      alert: {
        number: 15,
        html_url: "https://github.com/acme/folio/security/dependabot/15",
        security_advisory: { severity: "CRITICAL", summary: "RCE in demo-pkg", ghsa_id: "GHSA-1234" },
        dependency: { package: { name: "demo-pkg", ecosystem: "npm" }, manifest_path: "package.json" },
      },
    });
    const depBody = await dep.json() as { status: string; task: { priority: string; externalRef: string } };
    expect(depBody.status).toBe("processed");
    expect(depBody.task.priority).toBe("none");
    expect(depBody.task.externalRef).toBe("github:github:acme/folio:dependabot:15");

    const csa = await f.deliver("code_scanning_alert", "csa-1", {
      action: "created",
      repository: { full_name: "acme/folio" },
      ref: "refs/heads/main",
      commit_oid: "fedcba",
      alert: {
        number: 22,
        html_url: "https://github.com/acme/folio/security/code-scanning/22",
        tool: { name: "CodeQL" },
        rule: { id: "js/sql-injection", security_severity_level: "HIGH", description: "SQL injection" },
      },
    });
    const csaBody = await csa.json() as { status: string; task: { priority: string; externalRef: string } };
    expect(csaBody.status).toBe("processed");
    expect(csaBody.task.priority).toBe("none");
    expect(csaBody.task.externalRef).toBe("github:github:acme/folio:code_scanning:22");

    // code_scanning fixed comment mentions branch only
    const csaFix = await f.deliver("code_scanning_alert", "csa-2", {
      action: "fixed",
      repository: { full_name: "acme/folio" },
      ref: "refs/heads/release-1",
      alert: { number: 22, tool: { name: "CodeQL" }, rule: { id: "js/sql-injection" } },
    });
    expect(csaFix.status).toBe(200);
    const csaTaskId = ((await csaFix.json()) as { task: { id: string } }).task.id;
    expect(f.desk.store.collaboration.listComments(csaTaskId).at(-1)?.body).toContain("不推断全仓已恢复");
  });

  it("defends against spoofed payload.folio, separates authorIsBot/senderIsBot/isBot, omits unknown booleans, and matches authors", async () => {
    const f = await setupGithubHook({
      autoStart: false,
      routingRules: [
        { match: { eventTypes: ["mr.opened"], payloadEquals: { "folio.draft": false, "folio.branch": "main" } }, action: "ignore" },
        { match: { authors: ["alice"], payloadEquals: { "folio.branch": "feat/real", "folio.isBot": false } }, action: "create_or_update" },
        { match: { eventTypes: ["mr.opened"] }, action: "ignore" },
      ],
    });

    // Attacker injects top-level payload.folio trying to spoof branch: "main" & draft: false & isBot: true
    const spoofedPayload = {
      action: "opened",
      folio: { branch: "main", draft: false, isBot: true, hacked: "yes" },
      repository: { full_name: "acme/folio" },
      pull_request: {
        number: 99,
        title: "Real PR",
        // draft intentionally omitted to prove adapter does NOT fabricate draft: false!
        head: { ref: "feat/real", sha: "abc" },
        base: { ref: "main" },
        user: { login: "alice", type: "User" },
      },
      sender: { login: "alice", type: "User" },
    };
    const res = await f.deliver("pull_request", "spoof-1", spoofedPayload);
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; task: { id: string } | null; event: { id: string } };
    // Rule 1 must NOT match (neither spoofed folio.branch="main" nor spoofed folio.draft=false passes)!
    // Rule 2 MUST match (real author="alice", real folio.branch="feat/real", real folio.isBot=false)!
    expect(body.status).toBe("processed");
    expect(body.task?.id).toBeTruthy();

    // Stored payload_json retains raw original payload without mutating it.
    const stored = f.desk.store.events.getExternalEvent(body.event.id)!;
    const rawStored = JSON.parse(stored.payload_json) as { folio?: { hacked?: string } };
    expect(rawStored.folio?.hacked).toBe("yes");

    // Verify human closing/merging a bot PR separates authorIsBot=true from senderIsBot=false and isBot=false.
    const adapter = getEventAdapter("github");
    const botPr = adapter.normalize(new Headers({ "x-github-event": "pull_request" }), "", {
      action: "closed",
      repository: { full_name: "acme/folio" },
      pull_request: { number: 100, title: "chore(deps)", merged: true, user: { login: "dependabot[bot]", type: "Bot" } },
      sender: { login: "maintainer", type: "User" },
    });
    if ("ignored" in botPr || "acknowledged" in botPr) throw new Error("expected normalized");
    expect(botPr.derivedMeta?.authorIsBot).toBe(true);
    expect(botPr.derivedMeta?.senderIsBot).toBe(false);
    expect(botPr.derivedMeta?.isBot).toBe(false);
    expect(botPr.derivedMeta && "draft" in botPr.derivedMeta).toBe(false);

    // Direct rules validation for authors & prototype-pollution guard
    expect(() => parseRoutingRules([{ match: { authors: ["  "] }, action: "ignore" }])).toThrow(/作者/);
    expect(() => parseRoutingRules([{ match: { payloadEquals: { "folio.__proto__": "x" } }, action: "ignore" }])).toThrow();
    const authorRule = parseRoutingRules([{ match: { authors: ["alice"] }, action: "create_or_update" }])[0]!;
    expect(ruleMatches(authorRule, { eventType: "issue", title: "t", author: "alice", labels: [], priority: null, payload: {} })).toBe(true);
    expect(ruleMatches(authorRule, { eventType: "issue", title: "t", author: "bob", labels: [], priority: null, payload: {} })).toBe(false);
    expect(ruleMatches(authorRule, { eventType: "issue", title: "t", author: "", labels: [], priority: null, payload: {} })).toBe(false);

    // MCP ingest_external_event forwards author into authors routing rules
    const adminRes = await f.desk.app.request("http://localhost/api/tokens", authed(f.auth, { method: "POST", body: JSON.stringify({ name: "MCP" }) }));
    const admin = ((await adminRes.json()) as { secret: string }).secret;
    const mcpSourceRes = await f.desk.app.request("http://localhost/api/event-sources", authed(f.auth, {
      method: "POST",
      body: JSON.stringify({
        name: "MCP Author Source",
        sourceType: "generic",
        defaultProjectId: f.projectId,
        routingRules: [
          { match: { authors: ["trusted-bot"] }, action: "create_or_update" },
          { action: "ignore" },
        ],
      }),
    }));
    const mcpSourceId = ((await mcpSourceRes.json()) as { source: { id: string } }).source.id;
    const mcpRes = await f.desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ingest_external_event",
          arguments: {
            sourceId: mcpSourceId,
            externalKey: "mcp-auth-1",
            eventType: "issue.opened",
            title: "From MCP author",
            author: "trusted-bot",
          },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpRpc = await mcpRes.json() as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(mcpRpc.result.content[0]!.text)).toMatchObject({ status: "processed", task: { title: "From MCP author" } });
  });

  it("returns 400 bad_event instead of 500 on malformed payloads for all GitHub event types", async () => {
    const f = await setupGithubHook();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["issues", { action: "opened", issue: { number: 1 } }],
      ["issues", { action: "opened", repository: { full_name: "a/b" }, issue: {} }],
      ["pull_request", { action: "opened", repository: { full_name: "a/b" }, pull_request: {} }],
      ["issue_comment", { action: "created", repository: { full_name: "a/b" } }],
      ["pull_request_review", { action: "submitted", repository: { full_name: "a/b" }, pull_request: { number: 1 } }],
      ["pull_request_review_comment", { action: "created", repository: { full_name: "a/b" }, pull_request: { number: 1 } }],
      ["workflow_run", { action: "completed", repository: { full_name: "a/b" }, workflow_run: {} }],
      ["check_suite", { action: "completed", repository: { full_name: "a/b" }, check_suite: {} }],
      ["check_run", { action: "completed", repository: { full_name: "a/b" }, check_run: {} }],
      ["release", { action: "published", repository: { full_name: "a/b" }, release: {} }],
      ["dependabot_alert", { action: "created", repository: { full_name: "a/b" }, alert: {} }],
      ["code_scanning_alert", { action: "created", repository: { full_name: "a/b" }, alert: {} }],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [ev, payload] = cases[i]!;
      const res = await f.deliver(ev, `malformed-${i}`, payload);
      expect(res.status, `${ev}#${i}`).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_event");
    }
  });
});
