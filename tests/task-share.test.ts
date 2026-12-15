import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import { SHARE_HEADER, SHARE_MAX_MS, SHARE_MIN_MS, SHARE_PRESETS } from "../shared/share-link.js";
import { hashToken } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { redactSensitiveText } from "../server/redact.js";
import { resolveShareExpiry } from "../server/share.js";
import { shareAudience, shareExpiryDelay } from "../client/src/lib/share-link.js";
import { authed, bindRunToken, boot, cleanup, login } from "./helpers.js";

const origin = "http://localhost";
const now = Date.parse("2026-12-07T00:00:00.000Z");
const forbiddenKeys = new Set([
  "description", "acceptanceCriteria", "acceptance_criteria", "nextAction", "next_action", "closeReason", "close_reason", "closedBy",
  "projectName", "projectId", "project_id", "templateId", "artifacts", "attachments", "costSummary", "usage", "usage_json",
  "error", "lastMessage", "last_message", "notifications", "notification_json", "mentions", "mentions_json", "stageRunId", "stage_run_id",
  "token", "tokenHash", "token_hash", "cwd", "provider", "connectionId", "connection_id", "paseoAgentId", "paseo_agent_id",
  "modelCandidates", "isolateWorkspace", "timeoutSeconds", "externalRef", "externalUrl",
]);

describe("task share links", () => {
  let desk: OpenedFolio & { root: string; passphrase: string };

  afterEach(async () => {
    await desk?.close();
    if (desk) await cleanup(desk.root);
  });

  it("accepts only one expiry inside 10 minutes through 30 days", () => {
    expect(resolveShareExpiry({ preset: "1h" }, now)).toBe(new Date(now + SHARE_PRESETS["1h"]).toISOString());
    expect(resolveShareExpiry({ preset: "30d" }, now)).toBe(new Date(now + SHARE_MAX_MS).toISOString());
    expect(resolveShareExpiry({ expiresAt: new Date(now + SHARE_MIN_MS).toISOString() }, now)).toBe(new Date(now + SHARE_MIN_MS).toISOString());
    expect(resolveShareExpiry({ expiresAt: new Date(now + SHARE_MAX_MS).toISOString() }, now)).toBe(new Date(now + SHARE_MAX_MS).toISOString());
    for (const expiresAt of [now + SHARE_MIN_MS - 1, now + SHARE_MAX_MS + 1, now - 1000]) {
      expect(() => resolveShareExpiry({ expiresAt: new Date(expiresAt).toISOString() }, now)).toThrowError(expect.objectContaining({ status: 400, code: "bad_expiry" }));
    }
    expect(() => resolveShareExpiry({}, now)).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => resolveShareExpiry({ preset: "1h", expiresAt: new Date(now + SHARE_MIN_MS).toISOString() }, now)).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => resolveShareExpiry({ expiresAt: "tomorrow" }, now)).toThrowError(expect.objectContaining({ status: 400 }));
    const clock = Date.parse("2027-02-28T00:00:00.000Z");
    expect(() => resolveShareExpiry({ expiresAt: "2027-02-29T12:00:00Z" }, clock)).toThrowError(expect.objectContaining({ status: 400, code: "bad_expiry" }));
    expect(() => resolveShareExpiry({ expiresAt: "2027-02-28T12:00:00" }, clock)).toThrowError(expect.objectContaining({ status: 400, code: "bad_expiry" }));
    expect(resolveShareExpiry({ expiresAt: "2027-02-28T12:00:00.000Z" }, clock)).toBe("2027-02-28T12:00:00.000Z");
    expect(resolveShareExpiry({ expiresAt: "2027-03-01T00:00:00Z" }, clock)).toBe("2027-03-01T00:00:00.000Z");
    const expires = new Date(now + SHARE_MAX_MS).toISOString();
    const firstWait = shareExpiryDelay(expires, now);
    expect(firstWait).toBe(2_147_483_647);
    expect(shareExpiryDelay(expires, now + firstWait)).toBe(SHARE_MAX_MS - firstWait);
    expect(shareAudience("127.0.0.1")).toBe("loopback");
    expect(shareAudience("localhost")).toBe("loopback");
    expect(shareAudience("::1")).toBe("loopback");
    expect(shareAudience("folio.example")).toBe("remote");
  });

  it("serves one task's stage progress and nothing else", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const created = await create(desk, auth, "tsk_share", { preset: "1d" });
    expect(created.status).toBe(201);
    const body = await created.json() as { share: { id: string; status: string; includeComments: boolean; includeWorkflow: boolean }; token: string };
    expect(body.token).toMatch(/^fsh_[A-Za-z0-9_-]{43}$/);
    expect(body.share).toMatchObject({ status: "active", includeComments: false, includeWorkflow: false });
    expect(JSON.stringify(body.share)).not.toContain(body.token);

    const listed = await (await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, authed(auth))).json() as { shares: Array<{ id: string }> };
    expect(listed.shares.map((share) => share.id)).toContain(body.share.id);
    expect(JSON.stringify(listed)).not.toContain(body.token);
    const row = desk.store.shares.getTaskShareLink(body.share.id)!;
    expect(row.token_hash).toBe(hashToken(body.token));
    expect(JSON.stringify(row)).not.toContain(body.token);
    expect(JSON.stringify(desk.store.collaboration.listActivity("tsk_share"))).not.toContain(body.token);
    expect(redactSensitiveText(`header ${body.token}`)).not.toContain(body.token);

    const view = await readShare(desk, body.token);
    expect(view.status).toBe(200);
    expect(view.headers.get("set-cookie")).toBeNull();
    expect(view.headers.get("x-content-type-options")).toBe("nosniff");
    expect(view.headers.get("referrer-policy")).toBe("no-referrer");
    expect(view.headers.get("x-frame-options")).toBe("DENY");
    expect(view.headers.get("cache-control")).toBe("no-store");
    const payload = await view.json();
    expect(payload.task).toMatchObject({ title: "Visible title", status: "in_progress", workflowState: "running", completedAt: null, closedAt: null });
    expect(payload.task.currentStage).toEqual({ position: 0, total: 1, name: "Build" });
    expect(payload.stages).toEqual([expect.objectContaining({
      position: 0, name: "Build", status: "active", isCurrent: true,
      latestRun: expect.objectContaining({ attempt: 2, status: "running", deliverySummary: "NEW_DELIVERY" }),
    })]);
    expect(payload.stages[0].latestRun.deliverySummary).toBe("NEW_DELIVERY");
    expect(JSON.stringify(payload)).not.toContain("OLD_DELIVERY");
    expect(payload.stages[0]).not.toHaveProperty("kind");
    expect(payload.stages[0]).not.toHaveProperty("promptTemplate");
    expect(payload).not.toHaveProperty("comments");
    expect(forbidden(payload)).toEqual([]);
    for (const leak of leaks) expect(JSON.stringify(payload)).not.toContain(leak);
    expect(JSON.stringify(payload)).not.toContain("TITLE_OTHER");

    const session = await desk.app.request(`${origin}/api/auth/me`, { headers: { cookie: auth.cookie } });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ csrf: auth.csrf });
  });

  it("keeps unselected comments and workflow off the wire, including later updates", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const tokens = {
      plain: await tokenOf(create(desk, auth, "tsk_share", { preset: "7d" })),
      comments: await tokenOf(create(desk, auth, "tsk_share", { preset: "7d", includeComments: true })),
      workflow: await tokenOf(create(desk, auth, "tsk_share", { preset: "7d", includeWorkflow: true })),
      both: await tokenOf(create(desk, auth, "tsk_share", { preset: "7d", includeComments: true, includeWorkflow: true })),
    };
    desk.store.collaboration.insertComment({
      id: "cmt_new", task_id: "tsk_share", stage_run_id: "run_share", actor_type: "human", actor_name: "Owner",
      body: "COMMENT_NEW", created_at: "2026-12-07T03:00:00.000Z", notification_json: "[]", mentions_json: "[]",
    });
    desk.store.db.prepare("UPDATE task_stages SET status = 'delivered', updated_at = ? WHERE id = ?").run("2026-12-07T03:00:00.000Z", "stg_share");

    const plain = await (await readShare(desk, tokens.plain)).json();
    expect(plain).not.toHaveProperty("comments");
    expect(plain.stages[0]).not.toHaveProperty("promptTemplate");
    expect(JSON.stringify(plain)).not.toContain("COMMENT_RAW");
    expect(JSON.stringify(plain)).not.toContain("PROMPT_RAW");

    const comments = await (await readShare(desk, tokens.comments)).json();
    expect(comments.comments.map((comment: { body: string }) => comment.body)).toEqual(["COMMENT_RAW", "COMMENT_NEW"]);
    expect(comments.comments[0]).toEqual({ actorType: "human", actorName: "Owner", body: "COMMENT_RAW", createdAt: "2026-12-07T01:00:00.000Z" });
    expect(comments.stages[0]).not.toHaveProperty("kind");
    expect(JSON.stringify(comments)).not.toContain("NOTIFICATION_LEAK");
    expect(JSON.stringify(comments)).not.toContain("MENTION_LEAK");
    expect(JSON.stringify(comments)).not.toContain("PROMPT_RAW");

    const workflow = await (await readShare(desk, tokens.workflow)).json();
    expect(workflow).not.toHaveProperty("comments");
    expect(workflow.stages[0]).toMatchObject({ kind: "agent", autoAdvance: false, promptTemplate: "PROMPT_RAW", status: "delivered" });
    expect(JSON.stringify(workflow)).toContain("PROMPT_RAW");
    expect(JSON.stringify(workflow)).not.toContain("COMMENT_RAW");
    expect(JSON.stringify(workflow)).not.toContain("ARCHIVED_PROMPT_LEAK");

    const both = await (await readShare(desk, tokens.both)).json();
    expect(both.comments.at(-1).body).toBe("COMMENT_NEW");
    expect(both.stages[0].promptTemplate).toBe("PROMPT_RAW");
    expect(forbidden(both)).toEqual([]);
  });

  it("rejects illegal periods without writing and lists every legal preset", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const before = desk.store.shares.listTaskShareLinks("tsk_share").length;
    for (const expiresAt of [
      new Date(Date.now() + 9 * 60 * 1000).toISOString(),
      new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.now() - 60_000).toISOString(),
      "not-a-date",
    ]) {
      const response = await create(desk, auth, "tsk_share", { expiresAt });
      expect(response.status).toBe(400);
    }
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toHaveLength(before);
    const ids: string[] = [];
    for (const preset of ["1h", "1d", "7d", "30d"] as const) {
      const response = await create(desk, auth, "tsk_share", { preset, includeComments: false, includeWorkflow: false });
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as { share: { id: string } }).share.id);
    }
    const custom = await create(desk, auth, "tsk_share", { expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
    expect(custom.status).toBe(201);
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toHaveLength(ids.length + 1);
  });

  it("uses one 404 for a bad, expired, revoked, or deleted link and clears only that link", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const first = await tokenOf(create(desk, auth, "tsk_share", { preset: "1h" }));
    const second = await tokenOf(create(desk, auth, "tsk_share", { preset: "1d" }));
    const missing = await readShare(desk, "fsh_not-a-real-token");
    const query = await desk.app.request(`${origin}/api/share?token=fsh_querysecret`);
    expect(query.status).toBe(404);
    expect(await query.text()).not.toContain("fsh_querysecret");

    desk.store.db.prepare("UPDATE task_share_links SET expires_at = ? WHERE token_hash = ?").run("2020-01-01T00:00:00.000Z", hashToken(first));
    const expired = await readShare(desk, first);
    const shareId = desk.store.shares.findTaskShareLinkByHash(hashToken(second))!.id;
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/shares/${shareId}/revoke`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const revoked = await readShare(desk, second);
    expect((await readShare(desk, second)).status).toBe(404);
    const again = await desk.app.request(`${origin}/api/tasks/tsk_share/shares/${shareId}/revoke`, authed(auth, { method: "POST", body: "{}" }));
    expect(again.status).toBe(200);
    expect(desk.store.collaboration.listActivity("tsk_share").filter((row) => row.kind === "share_revoked")).toHaveLength(1);

    const third = await tokenOf(create(desk, auth, "tsk_share", { preset: "1h" }));
    desk.store.db.prepare("DELETE FROM tasks WHERE id = ?").run("tsk_share");
    const deleted = await readShare(desk, third);
    const english = await desk.app.request(`${origin}/api/share`, { headers: { [SHARE_HEADER]: "fsh_not-a-real-token", [FOLIO_LANGUAGE_HEADER]: "en" } });
    const bodies = await Promise.all([missing, expired, revoked, deleted].map(async (response) => {
      expect(response.status).toBe(404);
      expect(response.headers.get("set-cookie")).toBeNull();
      return response.text();
    }));
    expect(new Set(bodies).size).toBe(1);
    expect(await english.json()).toMatchObject({ error: { code: "not_found", message: "This share link is unavailable." } });
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toEqual([]);
  });

  it("hides the feature without a passphrase and drops links when the passphrase is cleared", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const token = await tokenOf(create(desk, auth, "tsk_share", { preset: "1d" }));
    expect((await readShare(desk, token)).status).toBe(200);

    expect(cli(desk, ["set", "--stdin"], "rotated site fixture\n").status).toBe(0);
    const rotated = await login(desk.app, "rotated site fixture");
    expect((await readShare(desk, token)).status).toBe(200);
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, authed(rotated))).status).toBe(200);

    expect(cli(desk, ["clear"]).status).toBe(0);
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toEqual([]);
    const cleared = await readShare(desk, token);
    expect(cleared.status).toBe(404);
    expect(await cleared.json()).toMatchObject({ error: { code: "not_found", message: "这条分享链接不可用。" } });
    const anonymous = await anonymousSession(desk);
    const denied = await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, authed(anonymous, { method: "POST", body: JSON.stringify({ preset: "1h" }) }));
    expect(denied.status).toBe(403);
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toEqual([]);

    expect(cli(desk, ["set", "--stdin"], "restored site fixture\n").status).toBe(0);
    const restored = await login(desk.app, "restored site fixture");
    expect((await readShare(desk, token)).status).toBe(404);
    expect((await create(desk, restored, "tsk_share", { preset: "1h" })).status).toBe(201);
  });

  it("still shares tasks with no stages, a completed task, and a closed task", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    desk.store.tasks.insertProject({ id: "prj_share", name: "PROJECT_NAME_LEAK", summary: "", created_at: stamp, updated_at: stamp });
    insertTask(desk, "tsk_empty", "in_progress", "idle");
    insertTask(desk, "tsk_done", "done", "completed");
    desk.store.tasks.updateTask("tsk_done", { completed_at: stamp, updated_at: stamp });
    insertTask(desk, "tsk_closed", "closed", "closed");
    desk.store.tasks.updateTask("tsk_closed", { closed_at: stamp, closed_by: "Owner", close_reason: "CLOSE_REASON_LEAK", updated_at: stamp });

    const empty = await (await readShare(desk, await tokenOf(create(desk, auth, "tsk_empty", { preset: "1h" })))).json();
    expect(empty.stages).toEqual([]);
    expect(empty.task.currentStage).toBeNull();
    const done = await (await readShare(desk, await tokenOf(create(desk, auth, "tsk_done", { preset: "1h" })))).json();
    expect(done.task).toMatchObject({ status: "done", workflowState: "completed", completedAt: stamp });
    const closed = await (await readShare(desk, await tokenOf(create(desk, auth, "tsk_closed", { preset: "1h" })))).json();
    expect(closed.task).toMatchObject({ status: "closed", workflowState: "closed", closedAt: stamp });
    expect(JSON.stringify(closed)).not.toContain("CLOSE_REASON_LEAK");
  });

  it("does not let a share credential or an agent token cross the other API", async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const token = await tokenOf(create(desk, auth, "tsk_share", { preset: "1h", includeComments: true, includeWorkflow: true }));
    const runToken = bindRunToken(desk.store, "run_share");
    const admin = `desk_${"a".repeat(40)}`;
    desk.store.db.prepare(`INSERT INTO agent_tokens(id, name, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at)
      VALUES ('tok_share', 'share-test', ?, 'desk_test', 'admin', 1, ?, NULL)`).run(hashToken(admin), stamp);

    expect((await desk.app.request(`${origin}/api/tasks/tsk_share`, { headers: { [SHARE_HEADER]: token, authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/comments`, { method: "POST", headers: { [SHARE_HEADER]: token, origin, "content-type": "application/json" }, body: "{\"body\":\"no\"}" })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/attachments/att_share`, { headers: { [SHARE_HEADER]: token } })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/agent/v1/tasks`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, { headers: { authorization: `Bearer ${admin}`, origin } })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, { headers: { authorization: `Bearer ${runToken}`, origin } })).status).toBe(401);
    expect((await desk.app.request(`${origin}/api/share`, { headers: { authorization: `Bearer ${admin}` } })).status).toBe(404);
    expect((await desk.app.request(`${origin}/api/share`, { headers: { authorization: `Bearer ${runToken}` } })).status).toBe(404);

    const noOrigin = await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, {
      method: "POST", headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, "content-type": "application/json" }, body: JSON.stringify({ preset: "1h" }),
    });
    expect(noOrigin.status).toBe(403);
    const badOriginHeaders = new Headers(authed(auth).headers);
    badOriginHeaders.set("origin", "https://evil.example");
    badOriginHeaders.set("content-type", "application/json");
    const badOrigin = await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, {
      method: "POST", headers: badOriginHeaders, body: JSON.stringify({ preset: "1h" }),
    });
    expect(badOrigin.status).toBe(403);
    const noCsrf = await desk.app.request(`${origin}/api/tasks/tsk_share/shares`, {
      method: "POST", headers: { cookie: auth.cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ preset: "1h" }),
    });
    expect(noCsrf.status).toBe(403);
    expect((await desk.app.request("http://evil.example/api/share", { headers: { [SHARE_HEADER]: token } })).status).toBe(403);
    expect((await readShare(desk, token)).status).toBe(200);
  });

  it("drops a create or revoke if the session is gone before the write commits", async () => {
    let arm: (() => Promise<void>) | null = null;
    desk = await boot({ beforeShareWrite: () => arm?.() });
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    const kept = await tokenOf(create(desk, auth, "tsk_share", { preset: "1d" }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    arm = () => {
      entered.resolve();
      return release.promise;
    };
    const creating = create(desk, auth, "tsk_share", { preset: "1h" });
    const revokingId = desk.store.shares.listTaskShareLinks("tsk_share")[0]!.id;
    const revoking = desk.app.request(`${origin}/api/tasks/tsk_share/shares/${revokingId}/revoke`, authed(auth, { method: "POST", body: "{}" }));
    await entered.promise;
    desk.store.db.prepare("DELETE FROM sessions").run();
    release.resolve();
    expect((await creating).status).toBe(401);
    expect((await revoking).status).toBe(401);
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toHaveLength(1);
    expect(desk.store.collaboration.listActivity("tsk_share").filter((row) => row.kind === "share_created" || row.kind === "share_revoked")).toHaveLength(1);
    expect((await readShare(desk, kept)).status).toBe(200);
  });

  it("works on the demo site and stays hidden when auth is not required", async () => {
    desk = await boot({ demo: true });
    const auth = await login(desk.app, desk.passphrase);
    seed(desk);
    expect((await create(desk, auth, "tsk_share", { preset: "1h" })).status).toBe(201);
    await desk.close();
    await cleanup(desk.root);

    desk = await boot();
    desk.store.db.prepare("DELETE FROM settings WHERE key = 'owner_hash'").run();
    const anonymous = await anonymousSession(desk);
    desk.store.tasks.insertProject({ id: "prj_share", name: "Open", summary: "", created_at: stamp, updated_at: stamp });
    insertTask(desk, "tsk_share", "in_progress", "idle");
    const response = await create(desk, anonymous, "tsk_share", { preset: "1h" });
    expect(response.status).toBe(403);
    expect(desk.store.shares.listTaskShareLinks("tsk_share")).toEqual([]);
    expect((await desk.app.request(`${origin}/api/share`, { headers: { [SHARE_HEADER]: "fsh_anything" } })).status).toBe(404);
  });
});

const stamp = "2026-12-07T00:00:00.000Z";
const leaks = [
  "DESCRIPTION_LEAK", "ACCEPTANCE_LEAK", "NEXT_ACTION_LEAK", "PROJECT_NAME_LEAK", "EXTERNAL_LEAK", "ARTIFACT_LEAK",
  "ATTACHMENT_LEAK", "ERROR_LEAK", "LAST_MESSAGE_LEAK", "CWD_LEAK", "PROVIDER_LEAK", "AGENT_LEAK", "USAGE_LEAK",
  "NOTIFICATION_LEAK", "MENTION_LEAK", "ARCHIVED_PROMPT_LEAK",
];

function seed(desk: OpenedFolio) {
  if (!desk.store.tasks.getProject("prj_share")) {
    desk.store.tasks.insertProject({ id: "prj_share", name: "PROJECT_NAME_LEAK", summary: "", created_at: stamp, updated_at: stamp });
  }
  if (!desk.store.tasks.getTask("tsk_share")) insertTask(desk, "tsk_share", "in_progress", "running");
  desk.store.tasks.updateTask("tsk_share", {
    description: "DESCRIPTION_LEAK", acceptance_criteria: "ACCEPTANCE_LEAK", next_action: "NEXT_ACTION_LEAK",
    external_ref: "EXTERNAL_LEAK", external_url: "https://example.invalid/EXTERNAL_LEAK", current_stage_id: "stg_share", updated_at: stamp,
  });
  desk.store.collaboration.insertArtifact({ id: "art_share", task_id: "tsk_share", label: "ARTIFACT_LEAK", href: "https://example.invalid/a", created_by: "Owner", created_at: stamp });
  desk.store.db.prepare(`INSERT INTO attachments(
    id, task_id, filename, mime_type, size_bytes, sha256, storage_backend, storage_key, uploaded_by_type, uploaded_by_name, created_at
  ) VALUES ('att_share', 'tsk_share', 'ATTACHMENT_LEAK.txt', 'text/plain', 1, 'abc', 'local', 'key', 'human', 'Owner', ?)`).run(stamp);
  desk.store.db.prepare(`INSERT INTO task_stages(
    id, task_id, position, kind, name, status, auto_advance, prompt_template, connection_id, cwd, provider, created_at, updated_at
  ) VALUES ('stg_share', 'tsk_share', 0, 'agent', 'Build', 'active', 0, 'PROMPT_RAW', 'con_share', 'CWD_LEAK', 'PROVIDER_LEAK', ?, ?)`).run(stamp, stamp);
  desk.store.db.prepare(`INSERT INTO task_stages(
    id, task_id, position, kind, name, status, auto_advance, prompt_template, archived_at, created_at, updated_at
  ) VALUES ('stg_old', 'tsk_share', 0, 'agent', 'Old', 'delivered', 1, 'ARCHIVED_PROMPT_LEAK', ?, ?, ?)`).run(stamp, stamp, stamp);
  desk.store.db.prepare(`INSERT INTO stage_runs(
    id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at, delivery_summary
  ) VALUES ('run_old', 'tsk_share', 'stg_share', 1, 'agent', 'delivered', ?, ?, 'OLD_DELIVERY')`).run(stamp, stamp);
  desk.store.db.prepare(`INSERT INTO stage_runs(
    id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at, delivery_summary, cwd, paseo_agent_id
  ) VALUES ('run_share', 'tsk_share', 'stg_share', 2, 'agent', 'running', ?, ?, 'NEW_DELIVERY', 'CWD_LEAK', 'AGENT_LEAK')`).run(stamp, stamp);
  desk.store.runs.updateStageRun("run_share", { error: "ERROR_LEAK", last_message: "LAST_MESSAGE_LEAK", usage_json: "USAGE_LEAK", updated_at: stamp });
  desk.store.collaboration.insertComment({
    id: "cmt_share", task_id: "tsk_share", stage_run_id: "run_share", actor_type: "human", actor_name: "Owner",
    body: "COMMENT_RAW", created_at: "2026-12-07T01:00:00.000Z", notification_json: "NOTIFICATION_LEAK", mentions_json: "MENTION_LEAK",
  });
  insertTask(desk, "tsk_other", "in_progress", "idle");
  desk.store.tasks.updateTask("tsk_other", { title: "TITLE_OTHER", updated_at: stamp });
}

function insertTask(desk: OpenedFolio, id: string, status: "in_progress" | "done" | "closed", workflow: "idle" | "running" | "completed" | "closed") {
  desk.store.tasks.insertTask({
    id, project_id: "prj_share", title: id === "tsk_share" ? "Visible title" : id, description: "", status,
    owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "", next_action: "", acceptance_criteria: "",
    created_at: stamp, updated_at: stamp, workflow_state: workflow, completed_at: status === "done" ? stamp : null,
  });
}

function create(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string, body: Record<string, unknown>) {
  return desk.app.request(`${origin}/api/tasks/${taskId}/shares`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
}

function readShare(desk: OpenedFolio, token: string) {
  return desk.app.request(`${origin}/api/share`, { headers: { [SHARE_HEADER]: token } });
}

async function tokenOf(response: Promise<Response> | Response): Promise<string> {
  const resolved = await response;
  expect(resolved.status).toBe(201);
  return ((await resolved.json()) as { token: string }).token;
}

function forbidden(value: unknown, found: string[] = []): string[] {
  if (!value || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (const item of value) forbidden(item, found);
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKeys.has(key)) found.push(key);
    forbidden(child, found);
  }
  return found;
}

async function anonymousSession(desk: OpenedFolio) {
  const response = await desk.app.request(`${origin}/api/auth/me`);
  expect(response.status).toBe(200);
  const me = await response.json() as { csrf: string };
  return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, csrf: me.csrf };
}

function cli(desk: OpenedFolio & { passphrase: string }, args: string[], input?: string) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, ["--import", "tsx", "cli/folio.ts", "passphrase", ...args], {
    env: { ...process.env, DESK_DATA_DIR: desk.dataDir, DESK_DEMO: "0", DESK_BIND: "127.0.0.1" }, encoding: "utf8", input,
  });
  if (error) throw error;
  return { status, output: stdout + stderr };
}
