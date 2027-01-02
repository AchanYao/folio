import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import Markdown from "react-markdown";
import { parse } from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_TOOLS, DISPATCH_TOOLS, SETUP_TOOLS, STAGE_TOOLS } from "../shared/agent-tools.js";
import { ERROR_CATALOG } from "../shared/errors.js";
import { SESSION_WATCH_TOOLS } from "../shared/dto/session-watches.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login } from "./helpers.js";

const root = path.resolve(import.meta.dirname, "..");
const skillDir = path.join(root, "skills", "folio");
const thinBundle = path.join(root, "cli", "dist", "folio-thin.mjs");

const PACKAGE_FILES = [
  "SKILL.md",
  "references/capabilities.md",
  "references/attachments.md",
  "agents/openai.yaml",
] as const;
const PACKAGE_FILE_SET = new Set<string>(PACKAGE_FILES);
const FOLIO_TOOLS_LANGUAGE = "folio-tools";
const CONDITIONAL_TOOLS = [
  "reject_stage",
  "update_task",
  "spawn_child_tasks",
  "patch_task_workflow",
  "get_setup_context",
  "submit_setup_proposal",
  "get_dispatch_context",
  "dispatch_task",
] as const;
const CONDITIONAL_TOOL_SET = new Set<string>(CONDITIONAL_TOOLS);
const STAGE_TOOL_SET = new Set<string>(STAGE_TOOLS);
const ADMIN_TOOL_SET = new Set<string>(ADMIN_TOOLS);
const SESSION_WATCH_TOOL_SET = new Set<string>(SESSION_WATCH_TOOLS);
const RUN_CONDITIONAL_TOOLS = new Set<string>([
  ...CONDITIONAL_TOOLS,
  ...SETUP_TOOLS.filter((name) => !STAGE_TOOL_SET.has(name)),
]);
const PATCH_OPERATIONS = new Set([
  "update_stage",
  "insert_stage",
  "remove_stage",
  "reorder_stages",
  "update_policy",
]);
const NON_TOOL_TERMS = new Set(
  Object.keys(ERROR_CATALOG).map((key) => key.slice(key.indexOf(".") + 1)),
);
const TOOL_PREFIXES = new Set(
  [...STAGE_TOOLS, ...ADMIN_TOOLS, ...SETUP_TOOLS, ...DISPATCH_TOOLS, ...SESSION_WATCH_TOOLS, ...CONDITIONAL_TOOLS]
    .map((name) => name.split("_")[0] ?? ""),
);
const REQUIRED_DOCUMENTED_TOOLS = [
  "create_task",
  "dispatch_task",
  "get_task_context",
  "add_comment",
  "add_evidence",
  "deliver_stage",
  "reject_stage",
  "submit_review_brief",
  "wait_for_task_events",
  "unlink_tasks",
  "subscribe_task",
  "list_task_subscriptions",
  "unsubscribe_task",
] as const;

const PRIVATE_PATTERNS = [
  { label: "absolute home path", pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+\// },
  { label: "absolute Windows home path", pattern: /[A-Za-z]:\\Users\\[^\\\s]+\\/i },
  { label: "concrete resource identifier", pattern: /\b(?:tpl|tsk|att|cmt|tstg|tok|con|run|prj|rol)_[A-Za-z0-9_-]{8,}\b/g },
  { label: "literal network origin", pattern: /\bhttps?:\/\/(?!localhost\b|127\.0\.0\.1\b|[a-z]+\.example\b)[a-z0-9][a-z0-9.-]+/gi },
  { label: "credential-like token", pattern: /\b(?:desk|folio_run)_[A-Za-z0-9_-]{20,}\b/g },
  { label: "literal bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/g },
];

type GuideFiles = Record<string, string>;
type LiveCatalogs = {
  admin: Set<string>;
  readonly: Set<string>;
  noPermission: Set<string>;
  runBase: Set<string>;
  runAll: Set<string>;
};
type Auth = { cookie: string; csrf: string };
type LiveFixture = {
  desk: OpenedFolio & { root: string; passphrase: string };
  auth: Auth;
  server: Server;
  base: string;
  home: string;
  cwd: string;
  connectionId: string;
  projectId: string;
  taskId: string;
  runId: string;
  stageId: string;
  linkedTaskId: string;
  adminToken: string;
  readonlyToken: string;
  noPermissionToken: string;
  runToken: string;
};
type ProcResult = { code: number; stdout: Buffer; stderr: string };

let liveFixture: LiveFixture;
let liveCatalogs: LiveCatalogs;
const extraFixtures: LiveFixture[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  liveFixture = await createLiveFixture();
  liveCatalogs = await collectLiveCatalogs(liveFixture);
}, 30_000);

afterAll(async () => {
  while (extraFixtures.length) {
    const fixture = extraFixtures.pop();
    if (fixture) await closeFixture(fixture);
  }
  if (liveFixture) await closeFixture(liveFixture);
});

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function human(
  desk: OpenedFolio,
  auth: Auth,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agentStage(name: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    position,
    kind: "agent",
    promptTemplate: "执行阶段任务",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
    ...extra,
  };
}

function recordFrom(body: unknown, key: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`response is not an object while reading ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`response is missing ${key}`);
  }
  return value as Record<string, unknown>;
}

function idFrom(body: unknown, key: string): string {
  const value = recordFrom(body, key).id;
  if (typeof value !== "string" || value.length === 0) throw new Error(`response is missing ${key}.id`);
  return value;
}

function secretFrom(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof (body as Record<string, unknown>).secret !== "string"
    || ((body as Record<string, unknown>).secret as string).length === 0) {
    throw new Error("token response is missing secret");
  }
  return (body as Record<string, string>).secret;
}

async function createLiveFixture(): Promise<LiveFixture> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  const auth = await login(desk.app, desk.passphrase);

  const connectionRes = await human(desk, auth, "POST", "/api/connections", {
    name: "Skill Contract",
    url: "ws://127.0.0.1:6767/ws",
    injectFolioMcp: false,
  });
  expect(connectionRes.status).toBe(201);
  const connectionId = idFrom(await connectionRes.json(), "connection");
  expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);

  const projectRes = await human(desk, auth, "POST", "/api/projects", {
    name: "Skill Contract",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(projectRes.status).toBe(201);
  const projectId = idFrom(await projectRes.json(), "project");

  const adminToken = secretFrom(await (await human(desk, auth, "POST", "/api/tokens", { name: "Skill Admin" })).json());
  const readonlyToken = secretFrom(await (await human(desk, auth, "POST", "/api/tokens", {
    name: "Skill Readonly",
    preset: "readonly",
  })).json());
  const noPermissionToken = secretFrom(await (await human(desk, auth, "POST", "/api/tokens", {
    name: "Skill Accept Only",
    permissions: ["tasks:accept"],
  })).json());

  const templateRes = await human(desk, auth, "POST", "/api/templates", {
    name: "Skill Contract Main",
    catalogConnectionId: connectionId,
    stages: [agentStage("实现", 0), agentStage("评审", 1)],
  });
  expect(templateRes.status).toBe(201);
  const templateId = idFrom(await templateRes.json(), "template");

  const taskRes = await human(desk, auth, "POST", "/api/tasks", {
    projectId,
    title: "Skill Contract Main",
    templateId,
  });
  expect(taskRes.status).toBe(201);
  const taskId = idFrom(await taskRes.json(), "task");
  expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const task = desk.store.tasks.getTask(taskId);
  if (!task?.current_run_id || !task.current_stage_id) throw new Error("task did not start");
  const runId = task.current_run_id;
  const stageId = task.current_stage_id;
  const runToken = bindRunToken(desk.store, runId);

  const linkedRes = await human(desk, auth, "POST", "/api/tasks", {
    projectId,
    title: "Skill Contract Linked",
  });
  expect(linkedRes.status).toBe(201);
  const linkedTaskId = idFrom(await linkedRes.json(), "task");
  expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/links`, {
    targetTaskId: linkedTaskId,
    relation: "relates_to",
  })).status).toBe(201);

  const server = createServer(getRequestListener(desk.app.fetch));
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const home = mkdtempSync(path.join(tmpdir(), "folio-skill-home-"));
  const cwd = path.join(home, "outside");
  mkdirSync(cwd, { recursive: true });

  return {
    desk,
    auth,
    server,
    base,
    home,
    cwd,
    connectionId,
    projectId,
    taskId,
    runId,
    stageId,
    linkedTaskId,
    adminToken,
    readonlyToken,
    noPermissionToken,
    runToken,
  };
}

async function closeFixture(fixture: LiveFixture): Promise<void> {
  const closed = Promise.withResolvers<void>();
  fixture.server.close(() => closed.resolve());
  await closed.promise;
  await fixture.desk.close();
  await cleanup(fixture.desk.root);
  rmSync(fixture.home, { recursive: true, force: true });
}

function useFixture(fixture: LiveFixture): LiveFixture {
  extraFixtures.push(fixture);
  return fixture;
}

async function listToolNames(desk: OpenedFolio, token: string): Promise<string[]> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as {
    result?: { tools?: Array<{ name?: unknown }> };
    error?: unknown;
  };
  expect(body.error).toBeUndefined();
  expect(Array.isArray(body.result?.tools)).toBe(true);
  return (body.result?.tools ?? []).flatMap((tool) => typeof tool.name === "string" ? [tool.name] : []);
}

async function createAllFlagsRunToken(fixture: LiveFixture): Promise<string> {
  const templateRes = await human(fixture.desk, fixture.auth, "POST", "/api/templates", {
    name: "Skill Contract All Flags",
    catalogConnectionId: fixture.connectionId,
    stages: [
      { name: "前序", position: 0, kind: "human_only", autoAdvance: true, promptTemplate: "确认" },
      agentStage("实现", 1, {
        allowAgentEditTask: true,
        allowAgentSpawnTasks: true,
        allowAgentEditFutureStages: true,
        allowAgentSubmitSetupProposal: true,
        allowAgentDispatch: true,
      }),
    ],
  });
  expect(templateRes.status).toBe(201);
  const templateId = idFrom(await templateRes.json(), "template");
  const taskRes = await human(fixture.desk, fixture.auth, "POST", "/api/tasks", {
    projectId: fixture.projectId,
    title: "Skill Contract All Flags",
    templateId,
  });
  expect(taskRes.status).toBe(201);
  const taskId = idFrom(await taskRes.json(), "task");
  expect((await human(fixture.desk, fixture.auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const started = fixture.desk.store.tasks.getTask(taskId);
  const humanStage = started?.current_stage_id
    ? fixture.desk.store.workflow.getTaskStage(started.current_stage_id)
    : undefined;
  if (!started?.current_run_id || !humanStage || humanStage.kind !== "human_only") {
    throw new Error("all-flags fixture did not start on human stage");
  }
  expect((await human(fixture.desk, fixture.auth, "POST", `/api/tasks/${taskId}/stages/${humanStage.id}/approve`, {
    summary: "前序完成",
    expectedRunId: started.current_run_id,
  })).status).toBe(200);
  const current = fixture.desk.store.tasks.getTask(taskId);
  if (!current?.current_run_id) throw new Error("all-flags fixture has no current run");
  return bindRunToken(fixture.desk.store, current.current_run_id);
}

async function collectLiveCatalogs(fixture: LiveFixture): Promise<LiveCatalogs> {
  const admin = new Set(await listToolNames(fixture.desk, fixture.adminToken));
  const readonly = new Set(await listToolNames(fixture.desk, fixture.readonlyToken));
  const noPermission = new Set(await listToolNames(fixture.desk, fixture.noPermissionToken));
  const runBase = new Set(await listToolNames(fixture.desk, fixture.runToken));
  const allFlagsToken = await createAllFlagsRunToken(fixture);
  const runAll = new Set(await listToolNames(fixture.desk, allFlagsToken));
  return { admin, readonly, noPermission, runBase, runAll };
}

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  lang?: string | null;
  value?: string;
  url?: string;
};

function visitMarkdown(markdown: string, visit: (node: MarkdownNode) => void): void {
  const walk = (node: MarkdownNode) => {
    visit(node);
    node.children?.forEach(walk);
  };
  // Use the existing CommonMark parser through react-markdown's AST plugin API.
  Markdown({ children: markdown, remarkPlugins: [() => (tree) => walk(tree as MarkdownNode)] });
}

function readPackageDirectory(dir: string): { files: GuideFiles; errors: string[] } {
  const files: GuideFiles = {};
  const errors: string[] = [];
  let rootStat;
  try {
    rootStat = lstatSync(dir);
  } catch {
    return { files, errors: [`skills/folio directory is missing: ${dir}`] };
  }
  if (rootStat.isSymbolicLink()) errors.push("skills/folio must be a real directory, not a symlink");
  if (!rootStat.isDirectory()) {
    errors.push("skills/folio must be a directory");
    return { files, errors };
  }

  const foundFiles: string[] = [];
  const foundDirs: string[] = [];
  const visit = (current: string, relativeDir: string): void => {
    for (const name of readdirSync(current).sort()) {
      const absolute = path.join(current, name);
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        errors.push(`unexpected symlink in package: ${relative}`);
        continue;
      }
      if (stat.isDirectory()) {
        foundDirs.push(relative);
        visit(absolute, relative);
        continue;
      }
      if (!stat.isFile()) {
        errors.push(`unexpected non-regular entry in package: ${relative}`);
        continue;
      }
      foundFiles.push(relative);
      const buffer = readFileSync(absolute);
      try {
        files[relative] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
      } catch {
        errors.push(`invalid UTF-8: ${relative}`);
      }
    }
  };
  visit(dir, "");

  for (const relative of foundFiles) {
    if (!PACKAGE_FILE_SET.has(relative)) errors.push(`unexpected file in package: ${relative}`);
  }
  for (const relative of PACKAGE_FILES) {
    if (!foundFiles.includes(relative)) errors.push(`missing required package file: ${relative}`);
  }
  for (const relative of foundDirs) {
    if (relative !== "references" && relative !== "agents") {
      errors.push(`unexpected directory in package: ${relative}`);
    }
  }
  return { files, errors };
}

function loadGuideFiles(): GuideFiles {
  const { files, errors } = readPackageDirectory(skillDir);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return files;
}

function extractFirstReadExample(files: GuideFiles): string {
  const commands: Array<{ file: string; command: string }> = [];
  for (const [file, markdown] of Object.entries(files)) {
    if (!file.endsWith(".md")) continue;
    visitMarkdown(markdown, (node) => {
      if (node.type !== "code" || !node.value) return;
      const command = node.value.trim();
      if (/\bfolio\s+tool\s+call\s+get_task_context\b/.test(command)) {
        commands.push({ file, command });
      }
    });
  }
  if (commands[0]?.file !== "SKILL.md") throw new Error("first-read example missing from SKILL.md");
  if (commands.length !== 1) throw new Error("expected one first-read example");
  return commands[0].command;
}

function firstReadStdin(example: string): string {
  // Extract the stdin bytes of a single printf pipeline. Do not execute Markdown as shell code.
  const match = /^printf[ \t]+(?:'%s'|"%s"|%s)[ \t]+'([^']*)'[ \t]*\|\s*folio[ \t]+tool[ \t]+call[ \t]+get_task_context$/.exec(example);
  if (!match) throw new Error("first-read example must pipe a literal JSON object into folio tool call get_task_context");
  return match[1]!;
}

function validatePrivateStrings(file: string, content: string): string[] {
  const errors: string[] = [];
  for (const { label, pattern } of PRIVATE_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    for (const match of content.matchAll(new RegExp(pattern.source, flags))) {
      if (match[0] === "prj_folio_task") continue;
      if (label === "concrete resource identifier" && !/[A-Z0-9]/.test(match[0])) continue;
      errors.push(`private identifier (${label}) in ${file}`);
    }
  }
  return errors;
}

function validateLocalLinks(file: string, content: string, files: GuideFiles): { errors: string[]; targets: Set<string> } {
  const errors: string[] = [];
  const targets = new Set<string>();
  // Package references are plain inline Markdown paths. Reject other markup
  // instead of silently ignoring targets the checker cannot resolve.
  visitMarkdown(content, (node) => {
    if (node.type === "html" || node.type === "definition" || node.type === "linkReference" || node.type === "imageReference") {
      errors.push(`unsupported reference syntax in ${file}`);
      return;
    }
    if (node.type !== "link" && node.type !== "image") return;
    const raw = node.url;
    if (!raw || /[\s<>?#%()]/.test(raw)) {
      errors.push(`unsupported reference syntax in ${file}`);
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//")) {
      errors.push(`external link not allowed in ${file}`);
      return;
    }
    if (raw.startsWith("/") || raw.startsWith("~") || raw.includes("\\")) {
      errors.push(`non-relative link in ${file}`);
      return;
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), raw));
    if (!PACKAGE_FILE_SET.has(resolved) || files[resolved] === undefined) {
      errors.push(`broken local reference in ${file}`);
    } else {
      targets.add(resolved);
    }
  });
  return { errors, targets };
}

function extractDiscoveredTools(files: GuideFiles): { tools: string[]; errors: string[] } {
  const errors: string[] = [];
  const blocks: string[] = [];
  visitMarkdown(files["references/capabilities.md"] ?? "", (node) => {
    if (node.type === "code" && node.lang === FOLIO_TOOLS_LANGUAGE) blocks.push(node.value ?? "");
  });
  if (blocks.length === 0) {
    return { tools: [], errors: ["missing folio-tools discover section"] };
  }
  if (blocks.length > 1) {
    errors.push(`expected exactly one folio-tools fence, found ${blocks.length}`);
  }
  const tools: string[] = [];
  for (const raw of blocks[0]!.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!/^[a-z][a-z0-9_]*$/.test(line)) {
      errors.push(`invalid tool name in folio-tools block: ${line}`);
      continue;
    }
    tools.push(line);
  }
  const unique = [...new Set(tools)];
  if (unique.length === 0) errors.push("empty folio-tools discover section");
  return { tools: unique, errors };
}

function backtickedTokens(markdown: string): string[] {
  const tokens: string[] = [];
  visitMarkdown(markdown, (node) => {
    if (node.type === "inlineCode" && node.value) tokens.push(node.value.trim());
  });
  return tokens;
}

function hasSkillMetadata(markdown: string): boolean {
  const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(markdown)?.[1];
  if (frontmatter === undefined) return false;
  try {
    const metadata = parse(frontmatter) as { name?: unknown; description?: unknown } | null;
    return metadata?.name === "folio" && typeof metadata.description === "string" && metadata.description.trim().length > 0;
  } catch {
    return false;
  }
}

function validateGuidePackage(files: GuideFiles, live: LiveCatalogs): string[] {
  const errors: string[] = [];
  const keys = Object.keys(files).sort();
  const expectedKeys = [...PACKAGE_FILES].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    errors.push(`package file set mismatch: ${keys.join(", ")}`);
  }

  for (const file of PACKAGE_FILES) {
    const content = files[file];
    if (content === undefined) {
      errors.push(`missing required package file: ${file}`);
      continue;
    }
    if (content.includes("\r")) errors.push(`CRLF line ending in ${file}`);
    if (content.startsWith("\uFEFF")) errors.push(`UTF-8 BOM in ${file}`);
    errors.push(...validatePrivateStrings(file, content));
    if (file.endsWith(".md")) {
      const links = validateLocalLinks(file, content, files);
      errors.push(...links.errors);
      if (file === "SKILL.md") {
        if (!hasSkillMetadata(content)) errors.push("SKILL.md needs YAML frontmatter with name: folio and a nonempty description");
        for (const required of ["references/capabilities.md", "references/attachments.md"]) {
          if (!links.targets.has(required)) {
            errors.push(`missing local reference to ${required} in SKILL.md`);
          }
        }
      }
    }
  }

  const yaml = files["agents/openai.yaml"];
  if (yaml !== undefined) {
    try {
      const parsed = parse(yaml) as unknown;
      const parsedRecord = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
      const rawInterface = parsedRecord?.interface;
      const iface = rawInterface && typeof rawInterface === "object" && !Array.isArray(rawInterface)
        ? rawInterface as Record<string, unknown>
        : null;
      if (!iface) {
        errors.push("agents/openai.yaml must define an interface mapping");
      } else {
        for (const key of ["display_name", "short_description", "default_prompt"]) {
          if (typeof iface[key] !== "string" || iface[key].trim().length === 0) {
            errors.push(`agents/openai.yaml missing interface.${key}`);
          }
        }
      }
    } catch (error) {
      errors.push(`agents/openai.yaml is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const discovered = extractDiscoveredTools(files);
  errors.push(...discovered.errors);
  const discoveredSet = new Set(discovered.tools);

  for (const required of REQUIRED_DOCUMENTED_TOOLS) {
    if (!discoveredSet.has(required)) {
      errors.push(`required tool missing from folio-tools block: ${required}`);
    }
  }

  for (const name of discovered.tools) {
    if (!live.admin.has(name)) errors.push(`unknown tool in folio-tools: ${name}`);
    if (STAGE_TOOL_SET.has(name) && !live.runBase.has(name)) {
      errors.push(`stage tool missing from run tools/list: ${name}`);
    }
    if (RUN_CONDITIONAL_TOOLS.has(name) && (!live.runAll.has(name) || live.runBase.has(name))) {
      errors.push(`conditional tool missing from enabled run tools/list: ${name}`);
    }
    if (SESSION_WATCH_TOOL_SET.has(name) && (live.runBase.has(name) || live.runAll.has(name))) {
      errors.push(`session-watch tool leaked into run tools/list: ${name}`);
    }
    const adminOnly = ADMIN_TOOL_SET.has(name)
      && !STAGE_TOOL_SET.has(name)
      && !CONDITIONAL_TOOL_SET.has(name)
      && !SESSION_WATCH_TOOL_SET.has(name);
    if (adminOnly && (live.runBase.has(name) || live.runAll.has(name))) {
      errors.push(`admin-only tool leaked into run tools/list: ${name}`);
    }
  }

  const invocationPattern = /\bfolio\s+tool\s+(?:call|info)\s+([a-z][a-z0-9_]*)\b/g;
  for (const [file, content] of Object.entries(files)) {
    for (const match of content.matchAll(invocationPattern)) {
      const name = match[1] ?? "";
      if (!discoveredSet.has(name)) {
        errors.push(`tool mention not in folio-tools block: ${name} (${file})`);
      }
      if (!live.admin.has(name)) {
        errors.push(`unknown tool in guide: ${name} (${file})`);
      }
    }
  }

  const actionTokenPattern = /^([a-z][a-z0-9]*)_[a-z0-9_]+$/;
  for (const [file, content] of Object.entries(files)) {
    if (!file.endsWith(".md")) continue;
    for (const token of backtickedTokens(content)) {
      const match = actionTokenPattern.exec(token);
      if (!match) continue;
      const prefix = match[1] ?? "";
      if (!TOOL_PREFIXES.has(prefix) || PATCH_OPERATIONS.has(token) || NON_TOOL_TERMS.has(token)) continue;
      if (!discoveredSet.has(token)) {
        errors.push(`tool-like name not in folio-tools block: ${token} (${file})`);
      }
      if (!live.admin.has(token)) {
        errors.push(`unknown tool in guide: ${token} (${file})`);
      }
    }
  }

  return errors;
}

function runProcess(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string }): Promise<ProcResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ProcResult>();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer | string) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk: Buffer | string) => stderr.push(Buffer.from(chunk)));
  child.on("error", reject);
  child.on("close", (code) => resolve({
    code: code ?? 1,
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr).toString("utf8"),
  }));
  if (options.stdin === undefined) child.stdin.end();
  else child.stdin.end(options.stdin);
  return promise;
}

function cliEnv(fixture: LiveFixture, token: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    FOLIO_CONFIG_PATH: path.join(fixture.home, "missing-config.json"),
    FOLIO_BASE_URL: fixture.base,
    FOLIO_TOKEN: token,
    ...extra,
  };
}

function runFolio(
  fixture: LiveFixture,
  token: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<ProcResult> {
  return runProcess(process.execPath, [thinBundle, ...args], {
    cwd: fixture.cwd,
    env: cliEnv(fixture, token, options.env ?? {}),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
  });
}

function runFirstRead(
  fixture: LiveFixture,
  example: string,
  token: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<ProcResult> {
  return runFolio(fixture, token, ["tool", "call", "get_task_context"], { env: extraEnv, stdin: firstReadStdin(example) });
}

function parsedError(stderr: string): { status?: number; code?: string; message?: string } | null {
  const text = stderr.trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return {
      ...(typeof record.status === "number" ? { status: record.status } : {}),
      ...(typeof record.code === "string" ? { code: record.code } : {}),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
    };
  } catch {
    return null;
  }
}

function pairedStageEnv(fixture: LiveFixture): NodeJS.ProcessEnv {
  return { FOLIO_TASK_ID: fixture.taskId, FOLIO_STAGE_RUN_ID: fixture.runId };
}

function expectStageView(result: ProcResult, fixture: LiveFixture): void {
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout.toString("utf8"))).toMatchObject({
    task: { id: fixture.taskId },
    currentRun: { id: fixture.runId },
    currentStage: { id: fixture.stageId },
    commentContext: { activeDecisions: expect.any(Array) },
    historySummary: { commentsTotal: expect.any(Number), runsTotal: expect.any(Number) },
  });
}

async function expectPairedFirstRead(files: GuideFiles, fixture: LiveFixture): Promise<void> {
  const example = extractFirstReadExample(files);
  expect(Object.hasOwn(JSON.parse(firstReadStdin(example)), "taskId"), "first-read example must omit taskId").toBe(false);
  const result = await runFirstRead(fixture, example, fixture.adminToken, pairedStageEnv(fixture));
  expectStageView(result, fixture);
  expect(result.stdout.toString("utf8")).not.toContain(fixture.adminToken);
  expect(result.stderr).not.toContain(fixture.adminToken);

  const noHeaders = await runFirstRead(fixture, example, fixture.adminToken);
  expect(noHeaders.code).toBe(1);
  expect(parsedError(noHeaders.stderr)).toMatchObject({ status: 400, code: "bad_field" });
  expect(parsedError(noHeaders.stderr)?.message).toContain("taskId cannot be empty");
  expect(noHeaders.stdout.length).toBe(0);
}

function cloneFiles(files: GuideFiles, mutate: (next: GuideFiles) => void): GuideFiles {
  const next = { ...files };
  mutate(next);
  return next;
}

function missingRoutes(files: GuideFiles, fixture: LiveFixture): string[] {
  const shape = (value: string) => value.replace(/\{[A-Za-z]+\}|:[A-Za-z]+/g, ":");
  const mounted = new Set(fixture.desk.app.routes.flatMap(({ method, path: route }) => [shape(route), `${method} ${shape(route)}`]));
  const discovered = Object.values(files).flatMap((value) => [...value.matchAll(/`(?:(GET|POST|DELETE|PATCH) )?(?:<baseUrl>|\{baseUrl\})?(\/api\/[A-Za-z0-9_/:{}-]+)`/g)]);
  return discovered.flatMap((m) => {
    const route = `${m[1] ? `${m[1]} ` : ""}${shape(m[2]!)}`;
    return mounted.has(route) ? [] : [m[2]!];
  });
}

function documentedAttachment(guide: string, action: "upload" | "download", values: Record<string, string>) {
  const template = new RegExp(`\`folio attachment ${action} ([^\`]+)\``).exec(guide)?.[1];
  if (!template) throw new Error(`Missing documented attachment ${action} command`);
  const value = (name: string) => {
    if (values[name] === undefined) throw new Error(`Unknown attachment placeholder: ${name}`);
    return values[name];
  };
  const required = (template.split("[")[0] ?? "").trim().split(/\s+/).map((part) => value(part.slice(1, -1)));
  const options = [...template.matchAll(/\[([^\s\]]+)(?: <([^>]+)>)?\]/g)].map(([, flags, placeholder]) => ({
    placeholder,
    variants: flags!.split("|").map((flag) => placeholder === undefined ? [flag] : [flag, value(placeholder)]),
  }));
  return { args: ["attachment", action, ...required], options };
}

describe("Folio Skill contract", () => {
  it("validates the four-file Skill package, LF/UTF-8 hygiene, local references, and private-string removal", () => {
    const { files, errors: structureErrors } = readPackageDirectory(skillDir);
    expect(structureErrors).toEqual([]);
    expect(Object.keys(files).sort()).toEqual([...PACKAGE_FILES].sort());

    expect(validateGuidePackage(files, liveCatalogs)).toEqual([]);
    expect(missingRoutes(files, liveFixture)).toEqual([]);
  });

  it("discovers, inspects, deletes, and re-reads a single link through the installed-style CLI", async () => {
    const f = useFixture(await createLiveFixture());
    const token = secretFrom(await (await human(f.desk, f.auth, "POST", "/api/tokens", {
      name: "Link operator", permissions: ["tasks:read", "tasks:write"],
    })).json());
    const list = await runFolio(f, token, ["tool", "list"]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout.toString("utf8")).toMatch(/^unlink_tasks\t/m);

    const info = await runFolio(f, token, ["tool", "info", "unlink_tasks"]);
    expect(info.code, info.stderr).toBe(0);
    const schema = JSON.parse(info.stdout.toString("utf8").split("Input Schema:\n")[1]!);
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["linkId", "taskId"]);
    expect(schema.required).toEqual(["taskId", "linkId"]);
    expect(schema.properties).toMatchObject({ taskId: { type: "string" }, linkId: { type: "string" } });

    async function context(taskId: string) {
      const readback = await runFolio(f, token, ["tool", "call", "get_task_context"], { stdin: JSON.stringify({ taskId }) });
      expect(readback.code, readback.stderr).toBe(0);
      return JSON.parse(readback.stdout.toString("utf8")) as {
        task: { id: string };
        links: Array<{ id: string; sourceTaskId: string; targetTaskId: string; relation: string }>;
      };
    }

    const targetBefore = await context(f.linkedTaskId);
    expect(targetBefore.links).toEqual([expect.objectContaining({
      id: expect.any(String), sourceTaskId: f.taskId, targetTaskId: f.linkedTaskId, relation: "relates_to",
    })]);
    const stdin = JSON.stringify({ taskId: f.linkedTaskId, linkId: targetBefore.links[0]!.id });
    const unlink = await runFolio(f, token, ["tool", "call", "unlink_tasks"], { stdin, env: pairedStageEnv(f) });
    expect(unlink.code, unlink.stderr).toBe(0);
    expect(JSON.parse(unlink.stdout.toString("utf8"))).toEqual({ ok: true });

    for (const taskId of [f.taskId, f.linkedTaskId]) {
      const after = await context(taskId);
      expect(after.task.id).toBe(taskId);
      expect(after.links).toEqual([]);
    }
  });

  it("replays an equivalently formatted first-read example", async () => {
    await expectPairedFirstRead({
      "SKILL.md": `~~~sh\nprintf  "%s" '{\n  "mode" : "stage"\n}' |\n  folio tool call get_task_context\n~~~\n`,
    }, liveFixture);
  });

  it("rejects a missing first-read example and the old explicit-ID recipe even if reformatted", async () => {
    const files = loadGuideFiles();
    const example = extractFirstReadExample(files);
    const withCommand = (command: string) => cloneFiles(files, (next) => {
      next["SKILL.md"] = next["SKILL.md"]!.replace(example, command);
    });
    await expect(expectPairedFirstRead(withCommand(""), liveFixture)).rejects.toThrow("first-read example missing");

    for (const json of [
      JSON.stringify({ taskId: liveFixture.taskId, mode: "stage" }),
      JSON.stringify({ taskId: liveFixture.taskId, mode: "stage" }, null, 2),
    ]) {
      const oldGuide = withCommand(`printf '%s' '${json}' | folio tool call get_task_context`);
      // This is a valid explicit-task call, but does not demonstrate the paired-header behavior.
      expectStageView(await runFirstRead(liveFixture, extractFirstReadExample(oldGuide), liveFixture.adminToken), liveFixture);
      await expect(expectPairedFirstRead(oldGuide, liveFixture)).rejects.toThrow("first-read example must omit taskId");
    }
    const competing = cloneFiles(files, (next) => {
      const old = JSON.stringify({ taskId: liveFixture.taskId, mode: "stage" });
      next["SKILL.md"] += `\n~~~bash\nprintf '%s' '${old}' | folio tool call get_task_context\n~~~\n`;
    });
    await expect(expectPairedFirstRead(competing, liveFixture)).rejects.toThrow("expected one first-read example");
  });

  it.each(["", "---\nname: [\n---\n", "---\nname: another-skill\ndescription: 'Find Folio'\n---\n", "---\nname: folio\ndescription: ' '\n---\n"])(
    "rejects a Skill without usable discovery metadata: %j", (metadata) => {
      const files = cloneFiles(loadGuideFiles(), (next) => {
        next["SKILL.md"] = next["SKILL.md"]!.replace(/^---\n[\s\S]*?\n---\n/, metadata);
      });
      expect(validateGuidePackage(files, liveCatalogs)).toContain("SKILL.md needs YAML frontmatter with name: folio and a nonempty description");
    },
  );

  it("does not count escaped link syntax as a readable package reference", () => {
    const files = cloneFiles(loadGuideFiles(), (next) => {
      next["SKILL.md"] = next["SKILL.md"]!.replace(/\[[^\]\n]+\]\(references\/(?:attachments|capabilities)\.md\)/g, "\\$&");
    });
    expect(validateGuidePackage(files, liveCatalogs)).toEqual(expect.arrayContaining([
      "missing local reference to references/attachments.md in SKILL.md",
      "missing local reference to references/capabilities.md in SKILL.md",
    ]));
  });

  it.each([
    "[broken heading](references/attachments.md#missing)",
    "[broken fragment](#missing)",
    "[other guide][missing]\n\n[missing]: references/missing.md",
    '<a href="references/missing.md">other guide</a>',
  ])("does not silently ignore unsupported reference syntax: %s", (reference) => {
    const files = cloneFiles(loadGuideFiles(), (next) => {
      next["SKILL.md"] += `\n${reference}\n`;
    });
    expect(validateGuidePackage(files, liveCatalogs)).toContain("unsupported reference syntax in SKILL.md");
  });

  it("rejects broken references, private strings, CRLF, and extra or linked entries", () => {
    const files = loadGuideFiles();
    const expectErrors = (label: string, next: GuideFiles, expected: string) => {
      const errors = validateGuidePackage(next, liveCatalogs);
      expect(errors.join("\n"), label).toContain(expected);
    };

    expectErrors("broken ref", cloneFiles(files, (next) => {
      next["SKILL.md"] = `${next["SKILL.md"]}\n[missing](references/missing.md)\n`;
    }), "broken local reference");

    expect(missingRoutes(cloneFiles(files, (next) => {
      next["references/attachments.md"] = next["references/attachments.md"]!.replace("/linked/", "/no-longer-linked/");
    }), liveFixture)).toHaveLength(1);

    expectErrors("external ref", cloneFiles(files, (next) => {
      next["SKILL.md"] = `${next["SKILL.md"]}\n[external](https://example.com/guide)\n`;
    }), "external link not allowed");

    expectErrors("absolute ref", cloneFiles(files, (next) => {
      next["SKILL.md"] = `${next["SKILL.md"]}\n[absolute](/etc/passwd)\n`;
    }), "non-relative link");

    expectErrors("private path", cloneFiles(files, (next) => {
      next["SKILL.md"] = `${next["SKILL.md"]}\n${["/Users/", "someone", "/work"].join("")}\n`;
    }), "private identifier");

    expectErrors("private resource id", cloneFiles(files, (next) => {
      next["references/capabilities.md"] = `${next["references/capabilities.md"]}\n${["tpl_", "AbCdEf123456"].join("")}\n`;
    }), "private identifier");

    expectErrors("CRLF", cloneFiles(files, (next) => {
      next["references/attachments.md"] = next["references/attachments.md"]!.replace(/\n/g, "\r\n");
    }), "CRLF line ending");

    expectErrors("extra file", { ...files, "references/extra.md": "extra\n" }, "package file set mismatch");
    expectErrors("invalid yaml", cloneFiles(files, (next) => {
      next["agents/openai.yaml"] = "interface: [\n";
    }), "not valid YAML");

    const temp = makeTemp("folio-skill-package-");
    const copy = path.join(temp, "folio");
    cpSync(skillDir, copy, { recursive: true });
    writeFileSync(path.join(copy, "references", "extra.md"), "extra\n");
    expect(readPackageDirectory(copy).errors.join("\n")).toContain("unexpected file in package");
    rmSync(path.join(copy, "references", "extra.md"));
    const withBom = path.join(copy, "SKILL.md");
    writeFileSync(withBom, `\uFEFF${files["SKILL.md"]!}`, "utf8");
    expect(validateGuidePackage(readPackageDirectory(copy).files, liveCatalogs).join("\n")).toMatch(/BOM/);
    symlinkSync(path.join(copy, "agents"), path.join(copy, "references", "linked"), process.platform === "win32" ? "junction" : "dir");
    expect(readPackageDirectory(copy).errors.join("\n")).toContain("unexpected symlink in package");
  });

  it("leaves conflicting prose beside a correct example to independent semantic review", async () => {
    const files = loadGuideFiles();
    const withStaleProse = cloneFiles(files, (next) => {
      next["SKILL.md"] = `${next["SKILL.md"]}\nEvery Folio tool call must always include taskId explicitly; never omit it.\n`;
    });
    // Structural and executable checks cannot decide whether surrounding prose is true.
    expect(validateGuidePackage(withStaleProse, liveCatalogs)).toEqual([]);
    await expectPairedFirstRead(withStaleProse, liveFixture);
  });

  it("verifies discovered guide tool names against live tools/list for admin, readonly, empty-permission, and stage-run identities", () => {
    const files = loadGuideFiles();
    const discovered = extractDiscoveredTools(files);
    expect(discovered.errors).toEqual([]);
    expect(discovered.tools.length).toBeGreaterThan(0);

    expect(liveCatalogs.noPermission.size).toBe(0);
    expect(liveCatalogs.readonly.size).toBeGreaterThan(0);
    expect([...liveCatalogs.readonly].every((name) => liveCatalogs.admin.has(name))).toBe(true);
    expect(liveCatalogs.readonly.has("create_task")).toBe(false);
    for (const watchTool of SESSION_WATCH_TOOLS) {
      expect(liveCatalogs.admin.has(watchTool), watchTool).toBe(true);
      expect(liveCatalogs.readonly.has(watchTool), watchTool).toBe(false);
    }

    for (const stageTool of STAGE_TOOLS) expect(liveCatalogs.runBase.has(stageTool), stageTool).toBe(true);
    for (const conditional of RUN_CONDITIONAL_TOOLS) {
      expect(liveCatalogs.runBase.has(conditional), conditional).toBe(false);
      expect(liveCatalogs.runAll.has(conditional), conditional).toBe(true);
    }
    for (const adminOnly of ["create_task", "delete_template", "list_roles", "update_prompt_template"]) {
      expect(liveCatalogs.runBase.has(adminOnly), adminOnly).toBe(false);
      expect(liveCatalogs.runAll.has(adminOnly), adminOnly).toBe(false);
    }

    expect(validateGuidePackage(files, liveCatalogs)).toEqual([]);
  });

  it("executes the extracted first-read example through the real thin CLI against isolated openFolio with positive and negative controls", async () => {
    const fixture = useFixture(await createLiveFixture());
    const files = loadGuideFiles();
    const example = extractFirstReadExample(files);
    const stageEnv = pairedStageEnv(fixture);

    await expectPairedFirstRead(files, fixture);

    for (const singleHeader of [
      { FOLIO_TASK_ID: fixture.taskId },
      { FOLIO_STAGE_RUN_ID: fixture.runId },
    ]) {
      const result = await runFirstRead(fixture, example, fixture.adminToken, singleHeader);
      expect(result.code).toBe(1);
      const error = parsedError(result.stderr);
      expect(error).toMatchObject({ status: 400, code: "bad_field" });
      expect(error?.message).toContain("Stage context is invalid");
    }

    const explicitEmpty = await runFolio(fixture, fixture.adminToken, ["tool", "call", "get_task_context"], {
      env: stageEnv,
      stdin: JSON.stringify({ mode: "stage", taskId: "" }),
    });
    expect(explicitEmpty.code).toBe(1);
    expect(parsedError(explicitEmpty.stderr)).toMatchObject({ status: 400, code: "bad_field" });

    const explicitOther = await runFolio(fixture, fixture.adminToken, ["tool", "call", "get_task_context"], {
      env: { FOLIO_TASK_ID: fixture.taskId },
      stdin: JSON.stringify({ mode: "stage", taskId: fixture.linkedTaskId }),
    });
    expect(explicitOther.code, explicitOther.stderr).toBe(0);
    expect(recordFrom(JSON.parse(explicitOther.stdout.toString("utf8")), "task").id).toBe(fixture.linkedTaskId);

    const forbiddenAttribution = await runFolio(fixture, fixture.adminToken, ["tool", "call", "add_comment"], {
      env: stageEnv,
      stdin: JSON.stringify({ body: "omitted taskId" }),
    });
    expect(forbiddenAttribution.code).toBe(1);
    const attributionError = parsedError(forbiddenAttribution.stderr);
    expect(attributionError).toMatchObject({ status: 400, code: "bad_field" });
    expect(attributionError?.message).toContain("even in a stage context");
    expect(attributionError?.message).toContain("Pass taskId explicitly");

    for (const env of [stageEnv, {}]) {
      const noPermission = await runFirstRead(fixture, example, fixture.noPermissionToken, env);
      expect(noPermission.code).toBe(1);
      // Without enough permission, even missing stage headers must not reach task validation.
      expect(parsedError(noPermission.stderr)).toMatchObject({ status: 403, code: "insufficient_permission" });
      expect(noPermission.stderr).not.toContain(fixture.noPermissionToken);
    }

    expectStageView(await runFirstRead(fixture, example, fixture.runToken), fixture);

    const adminListCli = await runFolio(fixture, fixture.adminToken, ["tool", "list", "--json"]);
    expect(adminListCli.code, adminListCli.stderr).toBe(0);
    const adminListBody = JSON.parse(adminListCli.stdout.toString("utf8")) as { tools?: Array<{ name?: string }> };
    expect(adminListBody).not.toHaveProperty("jsonrpc");
    expect(adminListBody).not.toHaveProperty("result");
    const adminListNames = (adminListBody.tools ?? []).flatMap((tool) => typeof tool.name === "string" ? [tool.name] : []);
    expect(new Set(adminListNames)).toEqual(liveCatalogs.admin);
    const runListCli = await runFolio(fixture, fixture.runToken, ["tool", "list", "--json"]);
    expect(runListCli.code, runListCli.stderr).toBe(0);
    const runListBody = JSON.parse(runListCli.stdout.toString("utf8")) as { tools?: Array<{ name?: string }> };
    expect(runListBody).not.toHaveProperty("jsonrpc");
    expect(runListBody).not.toHaveProperty("result");
    const runListNames = (runListBody.tools ?? []).flatMap((tool) => typeof tool.name === "string" ? [tool.name] : []);
    expect(new Set(runListNames)).toEqual(liveCatalogs.runBase);

    const deliver = await runFolio(fixture, fixture.adminToken, ["tool", "call", "deliver_stage"], {
      env: stageEnv,
      stdin: JSON.stringify({ summary: "完成阶段 1" }),
    });
    expect(deliver.code, deliver.stderr).toBe(0);
    const afterDeliver = fixture.desk.store.tasks.getTask(fixture.taskId);
    expect(afterDeliver?.current_run_id).not.toBe(fixture.runId);
    expect(afterDeliver?.current_stage_id).not.toBe(fixture.stageId);

    const staleRun = await runFolio(fixture, fixture.adminToken, ["tool", "call", "deliver_stage"], {
      env: stageEnv,
      stdin: JSON.stringify({ summary: "过期阶段误交付" }),
    });
    expect(staleRun.code).toBe(1);
    expect(parsedError(staleRun.stderr)).toMatchObject({ status: 409, code: "not_current" });
    const staleExplicitRun = await runFolio(fixture, fixture.adminToken, ["tool", "call", "deliver_stage"], {
      env: stageEnv,
      stdin: JSON.stringify({ taskId: fixture.taskId, stageRunId: fixture.runId, summary: "过期显式运行误交付" }),
    });
    expect(staleExplicitRun.code).toBe(1);
    expect(parsedError(staleExplicitRun.stderr)).toMatchObject({ status: 409, code: "not_current" });
    expect(fixture.desk.store.tasks.getTask(fixture.taskId)?.current_run_id).toBe(afterDeliver?.current_run_id);
  }, 30_000);

  it("executes the documented attachment upload/download commands and linked-task download route on the isolated server", async () => {
    const fixture = useFixture(await createLiveFixture());
    const guide = loadGuideFiles()["references/attachments.md"]!;
    const work = path.join(fixture.home, "attachment-work");
    mkdirSync(work, { recursive: true });
    const source = path.join(work, "sample.bin");
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13, ...Buffer.from("folio skill attachment", "utf8")]);
    writeFileSync(source, bytes);

    const upload = (taskId: string, name: string) => {
      const { args, options } = documentedAttachment(guide, "upload", { taskId, filePath: source, name, type: "application/octet-stream" });
      return [...args, ...options.flatMap(({ variants }) => variants[0]!)];
    };
    const uploaded = await runFolio(fixture, fixture.adminToken, upload(fixture.taskId, "sample.bin"));
    expect(uploaded.code, uploaded.stderr).toBe(0);
    const attachment = recordFrom(JSON.parse(uploaded.stdout.toString("utf8")), "attachment");
    expect(attachment.filename).toBe("sample.bin");
    expect(attachment.sizeBytes).toBe(bytes.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(uploaded.stdout.toString("utf8")).not.toContain(fixture.adminToken);

    const attachmentId = String(attachment.id);
    const target = path.join(work, "downloaded.bin");
    const download = documentedAttachment(guide, "download", { taskId: fixture.taskId, attachmentId, path: target });
    const outputVariants = download.options.find(({ placeholder }) => placeholder === "path")?.variants ?? [];
    expect(outputVariants).toHaveLength(2);
    for (const flags of outputVariants) {
      writeFileSync(target, "replace explicit output");
      const downloaded = await runFolio(fixture, fixture.adminToken, [...download.args, ...flags]);
      expect(downloaded.code, downloaded.stderr).toBe(0);
      expect(readFileSync(target)).toEqual(bytes);
      expect(JSON.parse(downloaded.stdout.toString("utf8"))).toMatchObject({ attachmentId, sizeBytes: bytes.length });
    }

    const defaultTarget = path.join(fixture.cwd, "sample.bin");
    writeFileSync(defaultTarget, "keep existing output");
    const refused = await runFolio(fixture, fixture.adminToken, download.args);
    expect(refused.code).toBe(1);
    expect(readFileSync(defaultTarget, "utf8")).toBe("keep existing output");
    const overwriteVariants = download.options.filter(({ placeholder }) => placeholder === undefined).flatMap(({ variants }) => variants);
    expect(overwriteVariants).toHaveLength(1);
    const forced = await runFolio(fixture, fixture.adminToken, [...download.args, ...overwriteVariants[0]!]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(readFileSync(defaultTarget)).toEqual(bytes);

    const linkedUploaded = await runFolio(fixture, fixture.adminToken, upload(fixture.linkedTaskId, "linked.bin"));
    expect(linkedUploaded.code, linkedUploaded.stderr).toBe(0);
    const linkedAttachment = recordFrom(JSON.parse(linkedUploaded.stdout.toString("utf8")), "attachment");
    const template = /`\{baseUrl\}(\/api\/[^`]+)`/.exec(guide)?.[1];
    expect(template, "linked export route in guide").toBeDefined();
    const ids = { taskId: fixture.taskId, linkedTaskId: fixture.linkedTaskId, attachmentId: String(linkedAttachment.id) };
    const linkedRoute = fixture.base + template!.replace(/\{(taskId|linkedTaskId|attachmentId)\}/g, (_, key: keyof typeof ids) => encodeURIComponent(ids[key]));
    const response = await fetch(linkedRoute, {
      headers: { authorization: `Bearer ${fixture.runToken}` },
      redirect: "error",
    });
    const responseBytes = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(200);
    expect(responseBytes).toEqual(bytes);
  }, 30_000);
});
