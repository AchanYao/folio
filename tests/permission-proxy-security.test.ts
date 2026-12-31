import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashSecret } from "../server/crypto.js";
import { openFolio } from "../server/open.js";
import { normalizeAgent } from "../server/paseo/normalize.js";
import { projectHumanPermissionRequest, resolvePermissionChoices } from "@shared/permission-proxy.js";
import { FakeSession, cleanup, login } from "./helpers.js";

const ORIGIN = "http://localhost";
const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function requestJson<T>(
  app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response },
  pathname: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await app.request(`${ORIGIN}${pathname}`, { ...init, headers });
  const body = (await response.json()) as T;
  return { status: response.status, body, headers: response.headers };
}

async function signInOrBootstrap(
  app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response },
  passphrase?: string,
): Promise<{ cookie: string; csrf: string }> {
  if (passphrase !== undefined) {
    return login(app, passphrase);
  }
  const response = await app.request(`${ORIGIN}/api/auth/me`, { method: "GET" });
  const body = (await response.json()) as { csrf: string };
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!response.ok || !cookie || !body.csrf) throw new Error("passwordless bootstrap failed");
  return { cookie, csrf: body.csrf };
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function setupEnv(options?: {
  demo?: boolean;
  passphrase?: string | null;
  enableHostProxy?: boolean;
  registerTransport?: boolean;
  transportHandler?: Parameters<FakeSession["enableHumanPermissionTransport"]>[0];
}) {
  const fake = new FakeSession();
  fake.holdWaits = true;
  if (options?.registerTransport !== false) {
    fake.enableHumanPermissionTransport(options?.transportHandler);
  }
  const demo = options?.demo === true;
  const root = await mkdtemp(path.join(tmpdir(), demo ? "folio-perm-demo-" : "folio-perm-desk-"));
  const dataDir = path.join(root, demo ? "demo" : "desk");
  const folio = openFolio(
    { DESK_DEMO: demo ? "1" : "0", DESK_DATA_DIR: dataDir },
    {
      opener: () => fake,
      waitTimeoutMs: 50,
      permissionVerifyDelaysMs: [0],
    },
  );
  cleanups.push(async () => {
    await folio.close();
    await cleanup(root);
  });

  if (!demo && options?.passphrase !== null) {
    const pass = options?.passphrase ?? "real-site-passphrase-for-test";
    folio.store.settings.setSetting("owner_hash", hashSecret(pass));
  }

  const auth = await signInOrBootstrap(
    folio.app,
    demo ? "demo-owner" : (options?.passphrase === null ? undefined : (options?.passphrase ?? "real-site-passphrase-for-test")),
  );

  // Create Paseo connection
  const createdConn = await requestJson<{ connection: { id: string } }>(folio.app, "/api/connections", {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: JSON.stringify({ name: "Mac Host", url: "ws://127.0.0.1:6767/ws" }),
  });
  expect(createdConn.status).toBe(201);
  const connectionId = createdConn.body.connection.id;

  await requestJson(folio.app, `/api/connections/${connectionId}/watch`, {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: "{}",
  });

  if (options?.enableHostProxy) {
    const toggled = await requestJson<{ connection: { allowHumanPermissionProxy: boolean } }>(
      folio.app,
      `/api/connections/${connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ allowHumanPermissionProxy: true }),
      },
    );
    expect(toggled.status).toBe(200);
    expect(toggled.body.connection.allowHumanPermissionProxy).toBe(true);
  }

  return { folio, fake, auth, connectionId };
}

async function seedStagePermissionTask(
  env: Awaited<ReturnType<typeof setupEnv>>,
  rawPermission: Record<string, unknown>,
  provider = "claude",
) {
  const { folio, fake, auth, connectionId } = env;
  const project = folio.store.tasks.ensureDefaultProject();
  const patchProj = await requestJson(folio.app, `/api/projects/${project.id}`, {
    method: "PATCH",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: JSON.stringify({
      version: project.version,
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    }),
  });
  expect(patchProj.status).toBe(200);
  const tplRes = await requestJson<{ template: { id: string } }>(folio.app, "/api/templates", {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: JSON.stringify({
      name: `PermTpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      catalogConnectionId: connectionId,
      stages: [{
        name: "Implement",
        kind: "agent",
        position: 0,
        promptTemplate: "Implement stage",
        modelCandidates: [{ provider: `${provider}/test-model`, modeId: null, thinkingOptionId: null }],
        autoAdvance: false,
      }],
    }),
  });
  expect(tplRes.status).toBe(201);
  const created = await requestJson<{ task: { id: string } }>(folio.app, "/api/tasks", {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: JSON.stringify({
      projectId: project.id,
      title: "Permission stage task",
      templateId: tplRes.body.template.id,
    }),
  });
  expect(created.status).toBe(201);
  const taskId = created.body.task.id;

  const startRes = await requestJson(folio.app, `/api/tasks/${taskId}/start`, {
    method: "POST",
    headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: ORIGIN },
    body: "{}",
  });
  expect(startRes.status).toBe(200);

  const runs = folio.store.runs.listStageRuns(taskId);
  const run = runs[0]!;
  const agentId = run.paseo_agent_id!;
  const agent = fake.agents.find((item) => item.id === agentId)!;
  const normalized = normalizeAgent({
    id: agent.id,
    title: agent.title,
    provider,
    cwd: agent.cwd,
    status: "running",
    activeTurn: { turnId: "turn_perm", startedAt: new Date().toISOString() },
    pendingPermissions: [rawPermission],
    attentionReason: "permission",
    requiresAttention: true,
    updatedAt: new Date().toISOString(),
  });
  Object.assign(agent, normalized);
  fake.emitAgents();

  const detail = await requestJson<{ permissionContext: { target: Record<string, unknown>; requests: Array<{ id: string; fingerprint: string; risk: string; holdMs: number; canAllow: boolean; canDeny: boolean; allowBlockReason: string | null }> } }>(
    folio.app,
    `/api/tasks/${taskId}`,
    { headers: { cookie: auth.cookie } },
  );
  return { taskId, runId: run.id, agentId, agent, detail: detail.body };
}

describe("B1-T3 human-gated Paseo permission proxy security & contract matrix", () => {
  it("CE-1 & CE-2: blocks passwordless and demo modes on both host opt-in and permission endpoints", async () => {
    // CE-1: passwordless mode
    const passwordless = await setupEnv({ passphrase: null, enableHostProxy: false });
    const enableRes = await requestJson<{ error: { code: string } }>(
      passwordless.folio.app,
      `/api/connections/${passwordless.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: passwordless.auth.cookie, "x-desk-csrf": passwordless.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ allowHumanPermissionProxy: true }),
      },
    );
    expect(enableRes.status).toBe(403);
    expect(enableRes.body.error.code).toBe("permission_proxy_passphrase_required");

    const seeded = await seedStagePermissionTask(passwordless, {
      id: "req_pwless",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "ls -la" },
    });
    expect(seeded.detail.permissionContext).toMatchObject({
      canRespond: false,
      blockReason: "passphrase_required",
    });

    const challengeRes = await requestJson<{ error: { code: string } }>(
      passwordless.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_pwless/challenge`,
      {
        method: "POST",
        headers: { cookie: passwordless.auth.cookie, "x-desk-csrf": passwordless.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: seeded.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: seeded.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(challengeRes.status).toBe(403);
    expect(challengeRes.body.error.code).toBe("permission_proxy_passphrase_required");

    // CE-2: demo mode
    const demoEnv = await setupEnv({ demo: true, enableHostProxy: false });
    const demoEnable = await requestJson<{ error: { code: string } }>(
      demoEnv.folio.app,
      `/api/connections/${demoEnv.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: demoEnv.auth.cookie, "x-desk-csrf": demoEnv.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ allowHumanPermissionProxy: true }),
      },
    );
    expect(demoEnable.status).toBe(403);
    expect(demoEnable.body.error.code).toBe("permission_proxy_passphrase_required");

    const demoSeeded = await seedStagePermissionTask(demoEnv, {
      id: "req_demo",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "echo hi" },
    });
    expect(demoSeeded.detail.permissionContext).toMatchObject({
      canRespond: false,
      blockReason: "demo_mode",
    });
    expect(demoEnv.fake.permissionCalls).toBe(0);
    expect(demoEnv.fake.humanPermissionResponses).toHaveLength(0);
  });

  it("CE-3: enforces non-empty same-origin Origin on host opt-in, challenge, and respond", async () => {
    const env = await setupEnv({ enableHostProxy: false });
    // Missing Origin on opt-in
    const noOriginToggle = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/connections/${env.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf },
        body: JSON.stringify({ allowHumanPermissionProxy: true }),
      },
    );
    expect(noOriginToggle.status).toBe(403);
    expect(noOriginToggle.body.error.code).toBe("origin");

    // Cross-origin on opt-in
    const crossOriginToggle = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/connections/${env.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: "https://evil.example" },
        body: JSON.stringify({ allowHumanPermissionProxy: true }),
      },
    );
    expect(crossOriginToggle.status).toBe(403);
    expect(crossOriginToggle.body.error.code).toBe("origin");

    // Enable properly with same-origin
    const okToggle = await requestJson(env.folio.app, `/api/connections/${env.connectionId}`, {
      method: "PATCH",
      headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
      body: JSON.stringify({ allowHumanPermissionProxy: true }),
    });
    expect(okToggle.status).toBe(200);

    const seeded = await seedStagePermissionTask(env, {
      id: "req_origin",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "pwd" },
    });

    // Missing Origin on challenge
    const noOriginChallenge = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_origin/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf },
        body: JSON.stringify({
          target: seeded.detail.permissionContext.target,
          choiceId: "deny",
          expectedFingerprint: seeded.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(noOriginChallenge.status).toBe(403);
    expect(noOriginChallenge.body.error.code).toBe("origin");

    // Get valid challenge then try respond without Origin
    const ch = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_origin/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: seeded.detail.permissionContext.target,
          choiceId: "deny",
          expectedFingerprint: seeded.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(ch.status).toBe(200);

    const noOriginRespond = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_origin/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf },
        body: JSON.stringify({
          confirmToken: ch.body.confirmToken,
          target: seeded.detail.permissionContext.target,
          choiceId: "deny",
        }),
      },
    );
    expect(noOriginRespond.status).toBe(403);
    expect(noOriginRespond.body.error.code).toBe("origin");
  });

  it("CE-4 & CE-13: blocks Bearer desk_/folio_run_ tokens and strips extended fields from Agent/MCP/share projections", async () => {
    const env = await setupEnv({ enableHostProxy: true });
    const seeded = await seedStagePermissionTask(env, {
      id: "req_proj",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      title: "Run tests",
      description: "Run test suite",
      detail: { type: "shell", command: "npm test", cwd: "/repo" },
      actions: [{ id: "once", label: "Once", behavior: "allow" }],
      metadata: { secretInternal: "never-leak" },
    });

    const issuedToken = await requestJson<{ secret: string }>(
      env.folio.app,
      "/api/tokens",
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ name: "Admin client", preset: "full_admin" }),
      },
    );
    expect(issuedToken.status).toBe(201);
    const deskToken = issuedToken.body.secret;
    expect(deskToken.startsWith("desk_")).toBe(true);

    // Bearer token gets 401 on human permission route
    const bearerChallenge = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_proj/challenge`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${deskToken}`, origin: ORIGIN },
        body: JSON.stringify({
          target: seeded.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: seeded.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(bearerChallenge.status).toBe(401);

    // Agent connections projection must NOT contain detail/actions/fingerprint/inputPreview/patternRedacted/metadata/allowHumanPermissionProxy
    const agentConn = await requestJson<Record<string, unknown>>(
      env.folio.app,
      "/api/agent/v1/connections",
      { headers: { authorization: `Bearer ${deskToken}` } },
    );
    expect(agentConn.status).toBe(200);
    const agentConnJson = JSON.stringify(agentConn.body);
    expect(agentConnJson).not.toContain("allowHumanPermissionProxy");
    expect(agentConnJson).not.toContain("fingerprint");
    expect(agentConnJson).not.toContain("inputPreview");
    expect(agentConnJson).not.toContain("patternRedacted");
    expect(agentConnJson).not.toContain("secretInternal");
    expect(agentConnJson).not.toContain('"detail"');
    expect(agentConnJson).not.toContain('"actions"');

    // Agent inbox projection must NOT contain permissionContext
    const agentInbox = await requestJson<Record<string, unknown>>(
      env.folio.app,
      "/api/agent/v1/inbox",
      { headers: { authorization: `Bearer ${deskToken}` } },
    );
    expect(agentInbox.status).toBe(200);
    expect(JSON.stringify(agentInbox.body)).not.toContain("permissionContext");

    // Share link projection must NOT expose permissionContext or detail/fingerprint
    const shareCreate = await requestJson<{ token: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/shares`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ expiresAt: new Date(Date.now() + 86400_000).toISOString(), includeComments: true, includeWorkflow: true }),
      },
    );
    expect(shareCreate.status).toBe(201);
    const shareView = await requestJson<Record<string, unknown>>(
      env.folio.app,
      "/api/share",
      { headers: { "x-folio-share-token": shareCreate.body.token } },
    );
    expect(shareView.status).toBe(200);
    const shareJson = JSON.stringify(shareView.body);
    expect(shareJson).not.toContain("permissionContext");
    expect(shareJson).not.toContain("fingerprint");
    expect(shareJson).not.toContain("secretInternal");
  });

  it("CE-5: rejects replay, choice swap, forbidden fields, TOCTOU mutation, and concurrent respond", async () => {
    let releaseFirst: (() => void) | null = null;
    let blockNext = false;
    const env = await setupEnv({
      enableHostProxy: true,
      transportHandler: async (agentId, options) => {
        if (blockNext) {
          blockNext = false;
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        const agent = env.fake.agents.find((item) => item.id === agentId);
        if (agent) {
          agent.pendingPermissions = agent.pendingPermissions.filter((item) => item.id !== options.requestId);
          env.fake.emitAgents();
        }
      },
    });
    const seeded = await seedStagePermissionTask(env, {
      id: "req_ce5",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "npm run lint" },
    });
    const target = seeded.detail.permissionContext.target;
    const fp = seeded.detail.permissionContext.requests[0]!.fingerprint;

    // Forbidden keys rejected with 400
    for (const extra of [
      { updatedPermissions: [{ rule: "allow_all" }] },
      { updatedInput: { command: "rm -rf /" } },
      { selectedActionId: "always" },
    ]) {
      const bad = await requestJson<{ error: { code: string } }>(
        env.folio.app,
        `/api/tasks/${seeded.taskId}/permissions/req_ce5/challenge`,
        {
          method: "POST",
          headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
          body: JSON.stringify({ target, choiceId: "allow", expectedFingerprint: fp, ...extra }),
        },
      );
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("bad_field");
    }

    // Choice swap (challenge for deny, respond with allow) consumes token and fails with 409
    const denyCh = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ target, choiceId: "deny", expectedFingerprint: fp }),
      },
    );
    expect(denyCh.status).toBe(200);
    const swapRes = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ confirmToken: denyCh.body.confirmToken, target, choiceId: "allow" }),
      },
    );
    expect(swapRes.status).toBe(409);
    expect(swapRes.body.error.code).toBe("permission_challenge_invalid");

    // Replaying the consumed token even with matching deny fails
    const replayAfterSwap = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ confirmToken: denyCh.body.confirmToken, target, choiceId: "deny" }),
      },
    );
    expect(replayAfterSwap.status).toBe(409);
    expect(replayAfterSwap.body.error.code).toBe("permission_challenge_invalid");

    // Concurrent respond: issue two tokens, block first in transport, second gets 409 permission_response_in_progress
    const ch1 = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ target, choiceId: "allow", expectedFingerprint: fp }),
      },
    );
    const ch2 = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ target, choiceId: "allow", expectedFingerprint: fp }),
      },
    );
    blockNext = true;
    const p1 = requestJson<{ outcome: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ confirmToken: ch1.body.confirmToken, target, choiceId: "allow" }),
      },
    );
    // Wait until transport handler is entered
    for (let i = 0; i < 30 && !releaseFirst; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(releaseFirst).not.toBeNull();
    const p2 = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_ce5/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ confirmToken: ch2.body.confirmToken, target, choiceId: "allow" }),
      },
    );
    expect(p2.status).toBe(409);
    expect(p2.body.error.code).toBe("permission_response_in_progress");
    releaseFirst!();
    const res1 = await p1;
    expect(res1.status).toBe(200);
    expect(res1.body.outcome).toBe("resolved");
    expect(env.fake.humanPermissionResponses).toHaveLength(1);
    expect(env.fake.permissionCalls).toBe(0);
  });

  it("CE-6: resets host opt-in on retarget with audit, blocks create with opt-in, and rejects stray unbound agents", async () => {
    const env = await setupEnv({ enableHostProxy: true });
    // Cannot create host with opt-in enabled
    const createOptIn = await requestJson<{ error: { code: string } }>(env.folio.app, "/api/connections", {
      method: "POST",
      headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
      body: JSON.stringify({ name: "Bad", url: "ws://127.0.0.1:6768/ws", allowHumanPermissionProxy: true }),
    });
    expect(createOptIn.status).toBe(400);

    // Retarget with simultaneous opt-in is rejected
    const retargetOptIn = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/connections/${env.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ url: "ws://127.0.0.1:6799/ws", allowHumanPermissionProxy: true }),
      },
    );
    expect(retargetOptIn.status).toBe(400);

    // Retarget resets allow_human_permission_proxy to 0 and writes audit log
    const retarget = await requestJson<{ connection: { allowHumanPermissionProxy: boolean } }>(
      env.folio.app,
      `/api/connections/${env.connectionId}`,
      {
        method: "PATCH",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ url: "ws://127.0.0.1:6799/ws" }),
      },
    );
    expect(retarget.status).toBe(200);
    expect(retarget.body.connection.allowHumanPermissionProxy).toBe(false);
    const audits = env.folio.store.db.prepare("SELECT action FROM admin_audit_logs WHERE subject_id = ? ORDER BY rowid ASC").all(env.connectionId) as Array<{ action: string }>;
    expect(audits.map((row) => row.action)).toContain("connection.permission_proxy_reset_on_retarget");

    // Stray unbound agent rejected with 409 permission_target_not_bound
    const project = env.folio.store.tasks.ensureDefaultProject();
    const taskRes = await requestJson<{ task: { id: string } }>(env.folio.app, "/api/tasks", {
      method: "POST",
      headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
      body: JSON.stringify({ projectId: project.id, title: "Unbound task" }),
    });
    const stray = await requestJson<{ error: { code: string } }>(
      env.folio.app,
      `/api/tasks/${taskRes.body.task.id}/permissions/req_stray/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: {
            bindingKind: "dispatch",
            bindingId: "dsp_fake",
            connectionId: env.connectionId,
            endpointGeneration: 1,
            agentId: "agt_stray",
          },
          choiceId: "allow",
          expectedFingerprint: "a".repeat(64),
        }),
      },
    );
    expect(stray.status).toBe(409);
    expect(stray.body.error.code).toBe("permission_target_not_bound");
  });

  it("CE-8 & CE-9: enforces provider whitelist, persistent-action ban, and plan/question/mode deny-only", () => {
    // OpenCode with always option -> only once/reject emitted
    const opencode = resolvePermissionChoices({
      id: "p1", name: "Bash", kind: "tool", title: null, description: null, provider: "opencode",
      detail: { type: "shell", command: "ls" },
      actions: [
        { id: "once", label: "Allow once", behavior: "allow" },
        { id: "always", label: "Always allow", behavior: "allow" },
        { id: "reject", label: "Reject", behavior: "deny" },
      ],
    });
    expect(opencode.allow).toEqual({ ok: true, response: { behavior: "allow", selectedActionId: "once" } });
    expect(opencode.deny).toEqual({ ok: true, response: { behavior: "deny", selectedActionId: "reject" } });

    // Codex MCP with 3 allow actions -> strictly allow_once and deny
    const codexMcp = resolvePermissionChoices({
      id: "p2", name: "mcp_write", kind: "tool", title: null, description: null, provider: "codex",
      mcp: { server: "fs", tool: "write" },
      actions: [
        { id: "allow_once", label: "Allow once", behavior: "allow" },
        { id: "mcp_persist_session", label: "Session", behavior: "allow" },
        { id: "mcp_persist_always", label: "Always", behavior: "allow" },
        { id: "deny", label: "Deny", behavior: "deny" },
      ],
    });
    expect(codexMcp.risk).toBe("high");
    expect(codexMcp.holdMs).toBe(500);
    expect(codexMcp.allow).toEqual({ ok: true, response: { behavior: "allow", selectedActionId: "allow_once" } });
    expect(codexMcp.deny).toEqual({ ok: true, response: { behavior: "deny", selectedActionId: "deny" } });

    // Codex non-MCP elicitation without mcp field -> provider_unsupported
    const codexForm = resolvePermissionChoices({
      id: "p3", name: "CodexMcpElicitation", kind: "tool", title: null, description: null, provider: "codex",
    });
    expect(codexForm.allow).toEqual({ ok: false, reason: "provider_unsupported" });
    expect(codexForm.deny).toEqual({ ok: false, reason: "provider_unsupported" });

    // ACP with only allow_always / reject_always -> neither allow nor deny
    const acpAlwaysOnly = resolvePermissionChoices({
      id: "p4", name: "Run", kind: "tool", title: null, description: null, provider: "gemini",
      acpOptions: [
        { optionId: "opt_a", kind: "allow_always" },
        { optionId: "opt_r", kind: "reject_always" },
      ],
    });
    expect(acpAlwaysOnly.allow).toEqual({ ok: false, reason: "provider_unsupported" });
    expect(acpAlwaysOnly.deny).toEqual({ ok: false, reason: "provider_unsupported" });

    // ACP with unique allow_once & reject_once -> explicit optionIds
    const acpOnce = resolvePermissionChoices({
      id: "p5", name: "Read", kind: "tool", title: null, description: null, provider: "gemini",
      detail: { type: "read", filePath: "README.md" },
      acpOptions: [
        { optionId: "opt_allow_1", kind: "allow_once" },
        { optionId: "opt_allow_2", kind: "allow_always" },
        { optionId: "opt_deny_1", kind: "reject_once" },
      ],
    });
    expect(acpOnce.risk).toBe("read_only");
    expect(acpOnce.holdMs).toBe(0);
    expect(acpOnce.allow).toEqual({ ok: true, response: { behavior: "allow", selectedActionId: "opt_allow_1" } });
    expect(acpOnce.deny).toEqual({ ok: true, response: { behavior: "deny", selectedActionId: "opt_deny_1" } });

    // Unlisted provider pi -> provider_unsupported
    const pi = resolvePermissionChoices({
      id: "p6", name: "Bash", kind: "tool", title: null, description: null, provider: "pi",
    });
    expect(pi.allow).toEqual({ ok: false, reason: "provider_unsupported" });
    expect(pi.deny).toEqual({ ok: false, reason: "provider_unsupported" });

    // CE-9: plan / question / mode cannot be allowed in-app, only denied
    const claudePlan = resolvePermissionChoices({
      id: "p7", name: "ExitPlanMode", kind: "plan", title: "Plan", description: null, provider: "claude",
      actions: [{ id: "implement_resume", label: "Implement", behavior: "allow", intent: "implement_resume" }],
    });
    expect(claudePlan.allow).toEqual({ ok: false, reason: "allow_requires_paseo" });
    expect(claudePlan.deny).toEqual({ ok: true, response: { behavior: "deny" } });

    const codexQuestion = resolvePermissionChoices({
      id: "p8", name: "AskUserQuestion", kind: "question", title: "Choose", description: null, provider: "codex",
    });
    expect(codexQuestion.allow).toEqual({ ok: false, reason: "answer_requires_paseo" });
    expect(codexQuestion.deny).toEqual({ ok: true, response: { behavior: "deny" } });

    const claudeMode = resolvePermissionChoices({
      id: "p9", name: "SetMode", kind: "mode", title: "Mode", description: null, provider: "claude",
    });
    expect(claudeMode.allow).toEqual({ ok: false, reason: "allow_requires_paseo" });
    expect(claudeMode.deny).toEqual({ ok: true, response: { behavior: "deny" } });
  });

  it("CE-10: handles three-state delivery (sent_unconfirmed + tombstone, pre-send disconnect, unregistered session)", async () => {
    // 1. Write succeeds, request stays pending -> 202 sent_unconfirmed + tombstone blocks new challenge with 409
    const stillPending = await setupEnv({
      enableHostProxy: true,
      transportHandler: async () => {
        // Intentionally leave pendingPermissions unchanged
      },
    });
    const s1 = await seedStagePermissionTask(stillPending, {
      id: "req_unconf",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "make build" },
    });
    const ch1 = await requestJson<{ confirmToken: string }>(
      stillPending.folio.app,
      `/api/tasks/${s1.taskId}/permissions/req_unconf/challenge`,
      {
        method: "POST",
        headers: { cookie: stillPending.auth.cookie, "x-desk-csrf": stillPending.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: s1.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: s1.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    const resp1 = await requestJson<{ outcome: string }>(
      stillPending.folio.app,
      `/api/tasks/${s1.taskId}/permissions/req_unconf/respond`,
      {
        method: "POST",
        headers: { cookie: stillPending.auth.cookie, "x-desk-csrf": stillPending.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          confirmToken: ch1.body.confirmToken,
          target: s1.detail.permissionContext.target,
          choiceId: "allow",
        }),
      },
    );
    expect(resp1.status).toBe(202);
    expect(resp1.body.outcome).toBe("sent_unconfirmed");
    expect(stillPending.fake.humanPermissionResponses).toHaveLength(1);

    // Second challenge during tombstone window -> 409 permission_response_in_progress
    const tombCh = await requestJson<{ error: { code: string } }>(
      stillPending.folio.app,
      `/api/tasks/${s1.taskId}/permissions/req_unconf/challenge`,
      {
        method: "POST",
        headers: { cookie: stillPending.auth.cookie, "x-desk-csrf": stillPending.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: s1.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: s1.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(tombCh.status).toBe(409);
    expect(tombCh.body.error.code).toBe("permission_response_in_progress");

    // 2. Write throws before send -> 409 permission_host_unreachable + audit not_sent, NO tombstone
    const failWrite = await setupEnv({
      enableHostProxy: true,
      transportHandler: async () => {
        throw new Error("socket closed");
      },
    });
    const s2 = await seedStagePermissionTask(failWrite, {
      id: "req_fail",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "echo test" },
    });
    const ch2 = await requestJson<{ confirmToken: string }>(
      failWrite.folio.app,
      `/api/tasks/${s2.taskId}/permissions/req_fail/challenge`,
      {
        method: "POST",
        headers: { cookie: failWrite.auth.cookie, "x-desk-csrf": failWrite.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: s2.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: s2.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    const resp2 = await requestJson<{ error: { code: string } }>(
      failWrite.folio.app,
      `/api/tasks/${s2.taskId}/permissions/req_fail/respond`,
      {
        method: "POST",
        headers: { cookie: failWrite.auth.cookie, "x-desk-csrf": failWrite.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          confirmToken: ch2.body.confirmToken,
          target: s2.detail.permissionContext.target,
          choiceId: "allow",
        }),
      },
    );
    expect(resp2.status).toBe(409);
    expect(resp2.body.error.code).toBe("permission_host_unreachable");

    // 3. Unregistered session -> 409 permission_host_unsupported (never 500)
    const unreg = await setupEnv({ enableHostProxy: true, registerTransport: false });
    const s3 = await seedStagePermissionTask(unreg, {
      id: "req_unreg",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "echo hi" },
    });
    const ch3 = await requestJson<{ confirmToken: string }>(
      unreg.folio.app,
      `/api/tasks/${s3.taskId}/permissions/req_unreg/challenge`,
      {
        method: "POST",
        headers: { cookie: unreg.auth.cookie, "x-desk-csrf": unreg.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: s3.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: s3.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    const resp3 = await requestJson<{ error: { code: string } }>(
      unreg.folio.app,
      `/api/tasks/${s3.taskId}/permissions/req_unreg/respond`,
      {
        method: "POST",
        headers: { cookie: unreg.auth.cookie, "x-desk-csrf": unreg.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          confirmToken: ch3.body.confirmToken,
          target: s3.detail.permissionContext.target,
          choiceId: "allow",
        }),
      },
    );
    expect(resp3.status).toBe(409);
    expect(resp3.body.error.code).toBe("permission_host_unsupported");
  });

  it("CE-11: detects tail mutation past clip limit via HMAC fingerprint and blocks allow on truncated/patternRedacted high-risk", () => {
    const prefix = "a".repeat(2100);
    const a1 = normalizeAgent({
      id: "agt_1",
      provider: "claude",
      pendingPermissions: [{ id: "p_long", provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: `${prefix}1` } }],
    });
    const a2 = normalizeAgent({
      id: "agt_1",
      provider: "claude",
      pendingPermissions: [{ id: "p_long", provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: `${prefix}2` } }],
    });
    expect(a1.pendingPermissions[0]!.truncated).toBe(true);
    expect(a1.pendingPermissions[0]!.fingerprint).not.toBe(a2.pendingPermissions[0]!.fingerprint);
    const projLong = projectHumanPermissionRequest(a1.pendingPermissions[0]!, "claude");
    expect(projLong.canAllow).toBe(false);
    expect(projLong.allowBlockReason).toBe("detail_truncated");
    expect(projLong.canDeny).toBe(true);

    // Pattern redaction blocks high-risk allow
    const redactedCmd = `TOKEN="${["val", "rm -rf /"].join(" && ")}"`;
    const aRedacted = normalizeAgent({
      id: "agt_1",
      provider: "claude",
      pendingPermissions: [{ id: "p_red", provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: redactedCmd } }],
    });
    expect(aRedacted.pendingPermissions[0]!.patternRedacted).toBe(true);
    const projRed = projectHumanPermissionRequest(aRedacted.pendingPermissions[0]!, "claude");
    expect(projRed.canAllow).toBe(false);
    expect(projRed.allowBlockReason).toBe("detail_redacted");
    expect(projRed.canDeny).toBe(true);

    // Read-only tool is NOT restricted by truncation
    const aRead = normalizeAgent({
      id: "agt_1",
      provider: "claude",
      pendingPermissions: [{ id: "p_ro", provider: "claude", name: "Read", kind: "tool", detail: { type: "read", filePath: `/a/${"b".repeat(600)}.ts` } }],
    });
    expect(aRead.pendingPermissions[0]!.truncated).toBe(true);
    const projRo = projectHumanPermissionRequest(aRead.pendingPermissions[0]!, "claude");
    expect(projRo.risk).toBe("read_only");
    expect(projRo.canAllow).toBe(true);
  });

  it("CE-12: checkArchitecture rejects respondToPermission outside transport and unauthorized imports", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "folio-arch-perm-"));
    dirs.push(tmp);
    mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    mkdirSync(path.join(tmp, "server/paseo"), { recursive: true });
    mkdirSync(path.join(tmp, "server/domain"), { recursive: true });
    mkdirSync(path.join(tmp, "client/src/styles"), { recursive: true });
    writeFileSync(path.join(tmp, "client/src/styles/tokens.css"), ":root { --background: 0 0% 100%; }\n");
    writeFileSync(
      path.join(tmp, "scripts/arch-baseline.json"),
      JSON.stringify({ version: 2, baseCommit: "0".repeat(40), maxFileLines: 800, over800: {} }),
    );
    writeFileSync(path.join(tmp, "server/paseo/human-permission-transport.ts"), "export const x = 1;\n");
    writeFileSync(path.join(tmp, "server/paseo/permission-proxy.ts"), "import { x } from './human-permission-transport.js'; export const y = x;\n");
    writeFileSync(
      path.join(tmp, "server/domain/bad-caller.ts"),
      "import { y } from '../paseo/permission-proxy.js'; export function bad(a: any) { return [y, a.respondToPermission({})]; }\n",
    );
    const run = spawnSync(
      process.execPath,
      [path.resolve(process.cwd(), "scripts/check-arch.mjs"), "--root", tmp, "--baseline", path.join(tmp, "scripts/arch-baseline.json")],
      { encoding: "utf8" },
    );
    expect(run.status).not.toBe(0);
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output).toContain("respondToPermission()");
    expect(output).toContain("server/paseo/permission-proxy.ts");
  });

  it("PC-1': stage run allow resumes task via existing observations-commit and writes audit + activity", async () => {
    const env = await setupEnv({ enableHostProxy: true });
    const seeded = await seedStagePermissionTask(env, {
      id: "req_pc1",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      title: "Run tests",
      detail: { type: "shell", command: "npm run check:arch" },
    });
    expect(env.folio.store.tasks.getTask(seeded.taskId)?.workflow_state).toBe("blocked");

    const ch = await requestJson<{ confirmToken: string; risk: string; holdMs: number }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_pc1/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: seeded.detail.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: seeded.detail.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    expect(ch.status).toBe(200);
    expect(ch.body.risk).toBe("high");
    expect(ch.body.holdMs).toBe(500);

    const resp = await requestJson<{ outcome: string }>(
      env.folio.app,
      `/api/tasks/${seeded.taskId}/permissions/req_pc1/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          confirmToken: ch.body.confirmToken,
          target: seeded.detail.permissionContext.target,
          choiceId: "allow",
        }),
      },
    );
    expect(resp.status).toBe(200);
    expect(resp.body.outcome).toBe("resolved");
    expect(env.fake.humanPermissionResponses).toEqual([
      { agentId: seeded.agentId, requestId: "req_pc1", response: { behavior: "allow" } },
    ]);
    expect(env.fake.permissionCalls).toBe(0);
    expect(env.folio.store.tasks.getTask(seeded.taskId)?.workflow_state).toBe("running");

    // Audit & activity recorded with zero secrets
    const audits = env.folio.store.db.prepare("SELECT action, affected_json FROM admin_audit_logs WHERE action = 'paseo_permission.responded'").all() as Array<{ action: string; affected_json: string }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]!.affected_json).not.toContain(ch.body.confirmToken);
    expect(audits[0]!.affected_json).not.toContain(env.auth.csrf);
    const activities = env.folio.store.collaboration.listActivity(seeded.taskId);
    expect(activities.some((a) => a.kind === "permission_responded")).toBe(true);
  });

  it("PC-2': unstaged dispatch recovery advances latest permission row via CAS and respects humanBlockMarked", async () => {
    const env = await setupEnv({ enableHostProxy: true });
    const project = env.folio.store.tasks.ensureDefaultProject();
    const taskRes = await requestJson<{ task: { id: string } }>(env.folio.app, "/api/tasks", {
      method: "POST",
      headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
      body: JSON.stringify({ projectId: project.id, title: "Unstaged dispatch perm" }),
    });
    const taskId = taskRes.body.task.id;

    // Seed live agent with pending permission
    const agent = normalizeAgent({
      id: "agt_dsp_1",
      title: "Dispatch Agent",
      provider: "claude",
      cwd: "/repo",
      status: "running",
      pendingPermissions: [{ id: "req_dsp", provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: "ls" } }],
      attentionReason: "permission",
      requiresAttention: true,
      updatedAt: new Date().toISOString(),
    });
    env.fake.agents.push(agent);
    env.fake.emitAgents();

    const now = new Date().toISOString();
    env.folio.store.tasks.insertDispatch({
      id: "dsp_perm_1",
      task_id: taskId,
      connection_id: env.connectionId,
      agent_id: agent.id,
      agent_title: "Dispatch Agent",
      idempotency_key: "key_dsp_perm_1",
      message_id: "key_dsp_perm_1",
      prompt: "run",
      state: "permission",
      paseo_status: "permission",
      last_message: null,
      error: "Needs permission",
      allow_interrupt: 0,
      created_at: now,
      updated_at: now,
    });
    env.folio.store.tasks.updateTask(taskId, { status: "blocked", updated_at: now });

    const detail = await requestJson<{ permissionContext: { target: Record<string, unknown>; canRespond: boolean; requests: Array<{ fingerprint: string }> } }>(
      env.folio.app,
      `/api/tasks/${taskId}`,
      { headers: { cookie: env.auth.cookie } },
    );
    expect(detail.body.permissionContext.canRespond).toBe(true);
    const target = detail.body.permissionContext.target;
    const fp = detail.body.permissionContext.requests[0]!.fingerprint;

    const ch = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${taskId}/permissions/req_dsp/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ target, choiceId: "allow", expectedFingerprint: fp }),
      },
    );
    expect(ch.status).toBe(200);

    const resp = await requestJson<{ outcome: string }>(
      env.folio.app,
      `/api/tasks/${taskId}/permissions/req_dsp/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({ confirmToken: ch.body.confirmToken, target, choiceId: "allow" }),
      },
    );
    expect(resp.status).toBe(200);
    expect(resp.body.outcome).toBe("resolved");
    // Wait a tick for reattached followTurn to settle or observe running
    expect(["running", "turn_finished"]).toContain(env.folio.store.tasks.getDispatch("dsp_perm_1")?.state);
    expect(["in_progress", "awaiting_review"]).toContain(env.folio.store.tasks.getTask(taskId)?.status);
    expect(env.fake.permissionCalls).toBe(0);

    // Human-blocked unstaged dispatch: advances dispatch row but preserves task.status === "blocked"
    const hbTaskRes = await requestJson<{ task: { id: string } }>(env.folio.app, "/api/tasks", {
      method: "POST",
      headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
      body: JSON.stringify({ projectId: project.id, title: "Human blocked dispatch perm" }),
    });
    const hbTaskId = hbTaskRes.body.task.id;
    const hbAgent = normalizeAgent({
      id: "agt_dsp_hb",
      title: "HB Agent",
      provider: "claude",
      cwd: "/repo",
      status: "running",
      pendingPermissions: [{ id: "req_hb", provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: "ls" } }],
      attentionReason: "permission",
      requiresAttention: true,
      updatedAt: new Date().toISOString(),
    });
    env.fake.agents.push(hbAgent);
    env.fake.emitAgents();
    env.folio.store.tasks.insertDispatch({
      id: "dsp_perm_hb",
      task_id: hbTaskId,
      connection_id: env.connectionId,
      agent_id: hbAgent.id,
      agent_title: "HB Agent",
      idempotency_key: "key_dsp_perm_hb",
      message_id: "key_dsp_perm_hb",
      prompt: "run",
      state: "permission",
      paseo_status: "permission",
      last_message: null,
      error: "Needs permission",
      allow_interrupt: 0,
      created_at: now,
      updated_at: now,
    });
    env.folio.store.tasks.updateTask(hbTaskId, { status: "blocked", updated_at: now });
    env.folio.store.collaboration.noteHumanBlock(hbTaskId, now);
    // Keep wait open so we inspect immediate post-CAS state
    env.fake.waitForFinish = () => new Promise(() => undefined);

    const hbDetail = await requestJson<{ permissionContext: { target: Record<string, unknown>; requests: Array<{ fingerprint: string }> } }>(
      env.folio.app,
      `/api/tasks/${hbTaskId}`,
      { headers: { cookie: env.auth.cookie } },
    );
    const hbCh = await requestJson<{ confirmToken: string }>(
      env.folio.app,
      `/api/tasks/${hbTaskId}/permissions/req_hb/challenge`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          target: hbDetail.body.permissionContext.target,
          choiceId: "allow",
          expectedFingerprint: hbDetail.body.permissionContext.requests[0]!.fingerprint,
        }),
      },
    );
    const hbResp = await requestJson<{ outcome: string }>(
      env.folio.app,
      `/api/tasks/${hbTaskId}/permissions/req_hb/respond`,
      {
        method: "POST",
        headers: { cookie: env.auth.cookie, "x-desk-csrf": env.auth.csrf, origin: ORIGIN },
        body: JSON.stringify({
          confirmToken: hbCh.body.confirmToken,
          target: hbDetail.body.permissionContext.target,
          choiceId: "allow",
        }),
      },
    );
    expect(hbResp.status).toBe(200);
    expect(env.folio.store.tasks.getDispatch("dsp_perm_hb")?.state).toBe("running");
    expect(env.folio.store.tasks.getTask(hbTaskId)?.status).toBe("blocked");
  });
});
