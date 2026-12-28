import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import { artifactHref } from "../server/http/validate.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const ACCEPTED_CASES: Array<[string, string]> = [
  ["D:/Code/sample-project/reports/verdict.md", "D:/Code/sample-project/reports/verdict.md"],
  ["D:\\Code\\sample-project\\reports\\verdict.md", "D:\\Code\\sample-project\\reports\\verdict.md"],
  ["c:/", "c:/"],
  ["C:\\", "C:\\"],
  ["C:\\Program Files\\My App\\report (1).md", "C:\\Program Files\\My App\\report (1).md"],
  ["  D:/a.md  ", "D:/a.md"],
  ["\\\\server\\share\\file.md", "\\\\server\\share\\file.md"],
  ["/tmp/a.md", "/tmp/a.md"],
  ["./a.md", "./a.md"],
  ["../a.md", "../a.md"],
  ["~/a.md", "~/a.md"],
  ["docs/a.md", "docs/a.md"],
  ["http://example.com/a", "http://example.com/a"],
  ["https://example.com/a?x=1#y", "https://example.com/a?x=1#y"],
  ["HTTPS://EXAMPLE.COM/A", "HTTPS://EXAMPLE.COM/A"],
];

const REJECTED_SCHEME_CASES = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "javascript://%0aalert(1)",
  "vbscript:msgbox(1)",
  "data:text/html,<script>alert(1)</script>",
  "file:///D:/a.md",
  "file:///etc/passwd",
  "ftp://example.com/a",
  "mailto:a@b.com",
  "D:",
  "D:relative\\path",
  "d:alert(1)",
  "http:foo",
  "https:bar",
];

const REJECTED_CONTROL_CASES = [
  "D:/a\nb.md",
  "D:/a\rb.md",
  "D:/a\tb.md",
  "D:/a\u0000b.md",
  "D:/a\u007fb.md",
];

function expectHttpError(run: () => unknown, status: number, code: string, errorKey: string): HttpError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpErr = error as HttpError;
    expect(httpErr.status).toBe(status);
    expect(httpErr.code).toBe(code);
    expect(httpErr.errorKey).toBe(errorKey);
    return httpErr;
  }
  expect.fail(`expected HttpError(${status}, ${code}, ${errorKey})`);
}

describe("artifactHref unit validation", () => {
  it("accepts Windows drive absolute paths, http(s) URLs, UNC, Unix, and relative paths", () => {
    for (const [input, expected] of ACCEPTED_CASES) {
      expect(artifactHref(input)).toBe(expected);
    }
  });

  it("rejects dangerous schemes, malformed http(s), bare drives, and relative drive paths", () => {
    for (const input of REJECTED_SCHEME_CASES) {
      expectHttpError(() => artifactHref(input), 400, "bad_href", "link.bad_href_scheme");
    }
  });

  it("rejects control characters including DEL", () => {
    for (const input of REJECTED_CONTROL_CASES) {
      expectHttpError(() => artifactHref(input), 400, "bad_href", "link.bad_href_control");
    }
  });

  it("rejects empty, blank, non-string, and overlong values", () => {
    for (const input of ["", "   "]) {
      expectHttpError(() => artifactHref(input), 400, "bad_field", "field.required");
    }
    for (const input of [123, null, undefined, { href: "D:/a.md" }, true]) {
      expectHttpError(() => artifactHref(input), 400, "bad_field", "field.must_be_text");
    }
    expect(artifactHref("a".repeat(2000))).toBe("a".repeat(2000));
    expectHttpError(() => artifactHref("a".repeat(2001)), 400, "bad_field", "field.too_long");
  });
});

async function setupFixture() {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);

  const connRes = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "local", url: "ws://127.0.0.1:6767/ws" }),
  }));
  expect(connRes.status).toBe(201);
  const { connection } = (await connRes.json()) as { connection: { id: string } };
  const watchRes = await desk.app.request(`http://localhost/api/connections/${connection.id}/watch`, authed(auth, {
    method: "POST",
    body: JSON.stringify({}),
  }));
  expect(watchRes.status).toBe(200);

  const projectRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: "Windows Path Project",
      defaultConnectionId: connection.id,
      defaultCwd: "/work/app",
    }),
  }));
  expect(projectRes.status).toBe(201);
  const { project } = (await projectRes.json()) as { project: { id: string } };

  const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: "Artifact href template",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{
        name: "Build",
        kind: "agent",
        position: 0,
        promptTemplate: "Build stage",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        autoAdvance: true,
        isolateWorkspace: false,
      }],
    }),
  }));
  expect(tplRes.status).toBe(201);
  const { template } = (await tplRes.json()) as { template: { id: string } };

  const taskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
    method: "POST",
    body: JSON.stringify({ projectId: project.id, title: "Artifact href test", templateId: template.id }),
  }));
  expect(taskRes.status).toBe(201);
  const { task } = (await taskRes.json()) as { task: { id: string } };

  const startRes = await desk.app.request(`http://localhost/api/tasks/${task.id}/start`, authed(auth, {
    method: "POST",
    body: JSON.stringify({}),
  }));
  expect(startRes.status).toBe(200);
  const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;

  const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "artifact-href-admin", scope: "admin" }),
  }));
  expect(tokenRes.status).toBe(201);
  const { secret: adminToken } = (await tokenRes.json()) as { secret: string };

  return { desk, auth, taskId: task.id, adminToken, runToken };
}

async function callMcpAddArtifact(
  desk: Awaited<ReturnType<typeof boot>>,
  token: string,
  args: Record<string, unknown>,
) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_artifact", arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
  return { status: response.status, isError: body.result?.isError === true, payload };
}

describe("artifact href validation across all three entry points", () => {
  it("accepts Windows drive paths, http(s), UNC, Unix, and relative paths and returns them on task read", async () => {
    const { desk, auth, taskId, adminToken, runToken } = await setupFixture();
    const valid = [
      "D:/Code/sample-project/reports/verdict.md",
      "D:\\Code\\sample-project\\reports\\verdict.md",
      "C:\\Program Files\\My App\\report (1).md",
      "\\\\server\\share\\file.md",
      "/tmp/a.md",
      "./a.md",
      "https://example.com/a?x=1#y",
    ];

    const expectedSaved: Array<{ label: string; href: string }> = [];

    for (const [idx, href] of valid.entries()) {
      const label = `human-${idx}`;
      const res = await desk.app.request(`http://localhost/api/tasks/${taskId}/artifacts`, authed(auth, {
        method: "POST",
        body: JSON.stringify({ label, href }),
      }));
      expect(res.status).toBe(201);
      expectedSaved.push({ label, href });
    }

    for (const [idx, href] of valid.entries()) {
      const label = `rest-${idx}`;
      const res = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label, href }),
      });
      expect(res.status).toBe(201);
      expectedSaved.push({ label, href });
    }

    for (const [idx, href] of valid.entries()) {
      const adminLabel = `mcp-admin-${idx}`;
      const adminCall = await callMcpAddArtifact(desk, adminToken, { taskId, label: adminLabel, href });
      expect(adminCall.isError).toBe(false);
      expectedSaved.push({ label: adminLabel, href });

      const runLabel = `mcp-run-${idx}`;
      const runCall = await callMcpAddArtifact(desk, runToken, { label: runLabel, href });
      expect(runCall.isError).toBe(false);
      expectedSaved.push({ label: runLabel, href });
    }

    const detailRes = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth, { method: "GET" }));
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { artifacts: Array<{ label: string; href: string }> };
    const byLabel = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label);
    expect(detail.artifacts.map(({ label, href }) => ({ label, href })).sort(byLabel)).toEqual(expectedSaved.sort(byLabel));
  });

  it("rejects invalid schemes, malformed http(s), bare/relative drives, control chars, and overlong inputs consistently", async () => {
    const { desk, auth, taskId, adminToken, runToken } = await setupFixture();
    const badEntries: Array<{
      label: unknown;
      href: unknown;
      code: string;
      englishMessage: string;
    }> = [
      ...REJECTED_SCHEME_CASES.map((href) => ({
        label: "bad scheme",
        href,
        code: "bad_href",
        englishMessage: "Only http(s) links or local paths are accepted.",
      })),
      ...REJECTED_CONTROL_CASES.map((href) => ({
        label: "bad control",
        href,
        code: "bad_href",
        englishMessage: "Links cannot contain control characters.",
      })),
      {
        label: "overlong href",
        href: "a".repeat(2001),
        code: "bad_field",
        englishMessage: "Link is too long (length 2001, max 2000).",
      },
      {
        label: "a".repeat(121),
        href: "D:/valid.md",
        code: "bad_field",
        englishMessage: "Artifact label is too long (length 121, max 120).",
      },
    ];

    for (const entry of badEntries) {
      const humanRes = await desk.app.request(`http://localhost/api/tasks/${taskId}/artifacts`, authed(auth, {
        method: "POST",
        body: JSON.stringify({ label: entry.label, href: entry.href }),
      }));
      expect(humanRes.status).toBe(400);
      const humanBody = (await humanRes.json()) as { error: { code: string } };
      expect(humanBody.error.code).toBe(entry.code);

      const restRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label: entry.label, href: entry.href }),
      });
      expect(restRes.status).toBe(400);
      const restBody = (await restRes.json()) as { error: { code: string; message: string } };
      expect(restBody.error.code).toBe(entry.code);
      expect(restBody.error.message).toBe(entry.englishMessage);

      const mcpAdmin = await callMcpAddArtifact(desk, adminToken, { taskId, label: entry.label, href: entry.href });
      expect(mcpAdmin.isError).toBe(true);
      expect(mcpAdmin.payload).toEqual({
        status: 400,
        code: entry.code,
        message: entry.englishMessage,
      });

      const mcpRun = await callMcpAddArtifact(desk, runToken, { label: entry.label, href: entry.href });
      expect(mcpRun.isError).toBe(true);
      expect(mcpRun.payload).toEqual({
        status: 400,
        code: entry.code,
        message: entry.englishMessage,
      });
    }
  });
});
