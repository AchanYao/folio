import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { worktreeBasePatch } from "../client/src/lib/worktree-base-patch.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("project editor worktree base patch", () => {
  it("omits the field when the user has not changed the select", () => {
    expect(worktreeBasePatch(false, "origin/dev")).toEqual({});
    expect(worktreeBasePatch(false, "")).toEqual({});
  });

  it("sends the selected ref or null after the user changes the select, including the ref they opened with", () => {
    expect(worktreeBasePatch(true, "origin/dev")).toEqual({ worktreeBase: "origin/dev" });
    expect(worktreeBasePatch(true, "main")).toEqual({ worktreeBase: "main" });
    expect(worktreeBasePatch(true, "")).toEqual({ worktreeBase: null });
  });

  it("keeps a baseline written while the editor was open unless the user reselects or clears", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/projects", { name: "并发", summary: "旧简介", worktreeBase: "origin/dev" });
    expect(created.status).toBe(201);
    const projectId = (await readProject(created)).id;

    const raced = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "main" });
    expect(raced.status).toBe(200);

    const summaryOnly = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, {
      summary: "只改简介",
      ...worktreeBasePatch(false, "origin/dev"),
    });
    expect(summaryOnly.status).toBe(200);
    const kept = await readProject(summaryOnly);
    expect(kept.summary).toBe("只改简介");
    expect(kept.worktreeBase).toBe("main");

    const reselected = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, {
      summary: "改回打开时的分支",
      ...worktreeBasePatch(true, "origin/dev"),
    });
    expect(reselected.status).toBe(200);
    expect((await readProject(reselected)).worktreeBase).toBe("origin/dev");

    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "main" })).status).toBe(200);
    const cleared = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, {
      summary: "清空基线",
      ...worktreeBasePatch(true, ""),
    });
    expect(cleared.status).toBe(200);
    const empty = await readProject(cleared);
    expect(empty.summary).toBe("清空基线");
    expect(empty.worktreeBase).toBeNull();
  });
});

async function boot(): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-worktree-base-patch-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => new FakeSession(), waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })));
}

async function readProject(response: Response): Promise<{ id: string; summary: string; worktreeBase: string | null }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("project" in body)) throw new Error("missing project");
  const project = body.project;
  if (!project || typeof project !== "object" || !("id" in project) || typeof project.id !== "string") throw new Error("missing project");
  if (!("summary" in project) || typeof project.summary !== "string") throw new Error("missing summary");
  if (!("worktreeBase" in project) || (project.worktreeBase !== null && typeof project.worktreeBase !== "string")) throw new Error("bad worktreeBase");
  return { id: project.id, summary: project.summary, worktreeBase: project.worktreeBase };
}
