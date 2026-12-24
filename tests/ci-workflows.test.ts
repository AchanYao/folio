import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "..");

interface WorkflowStep {
  name?: string;
  id?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  run?: string;
}

interface WorkflowJob {
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  steps: WorkflowStep[];
}

interface TriggerConfig {
  branches?: string[];
  "branches-ignore"?: string[];
  paths?: string[];
  "paths-ignore"?: string[];
}

interface WorkflowDoc {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, WorkflowJob>;
}

interface DependabotUpdate {
  "package-ecosystem": string;
  directory: string;
  schedule: { interval: string; day?: string };
  "open-pull-requests-limit"?: number;
  ignore?: Array<{ "dependency-name": string }>;
  groups?: Record<
    string,
    {
      "dependency-type"?: string;
      "update-types"?: string[];
      patterns?: string[];
    }
  >;
}

interface DependabotDoc {
  version: number;
  updates: DependabotUpdate[];
}

const ACTION_REF_PATTERN = /^(?:v\d+(?:\.\d+)*|[0-9a-fA-F]{40})$/;

function usesAction(step: WorkflowStep, action: string): boolean {
  if (typeof step.uses !== "string") return false;
  const parts = step.uses.split("@");
  if (parts.length !== 2) return false;
  const [name, ref] = parts;
  return name === action && ref !== undefined && ACTION_REF_PATTERN.test(ref);
}

function readWorkflowRaw(file: string): string {
  return readFileSync(path.join(root, ".github", "workflows", file), "utf8");
}

function readWorkflow(file: string): WorkflowDoc {
  return parse(readWorkflowRaw(file)) as WorkflowDoc;
}

function readDependabot(): DependabotDoc {
  const raw = readFileSync(path.join(root, ".github", "dependabot.yml"), "utf8");
  return parse(raw) as DependabotDoc;
}

function dailyCronMinutes(cron: string): number {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5 || parts[2] !== "*" || parts[3] !== "*" || parts[4] !== "*") {
    throw new Error(`Expected daily cron expression, got: ${cron}`);
  }
  const minute = Number(parts[0]);
  const hour = Number(parts[1]);
  return hour * 60 + minute;
}

describe("CI workflow convergence and Dependabot contract", () => {
  it("breaks release-please recursive CI triggers by using github.token only", () => {
    const raw = readWorkflowRaw("release-please.yml");
    const workflow = parse(raw) as WorkflowDoc;

    expect(workflow.name).toBe("release-please");
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect((workflow.on.push as TriggerConfig).branches).toEqual(["main"]);
    expect(workflow.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    expect(workflow.concurrency.group).toContain("release-please");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);

    const releaseStep = workflow.jobs["release-please"]?.steps.find((step) =>
      usesAction(step, "googleapis/release-please-action"),
    );
    expect(releaseStep).toBeDefined();
    expect(releaseStep?.with?.token).toBe("${{ github.token }}");
    expect(raw).not.toContain("RELEASE_PLEASE_TOKEN");
  });

  it("keeps check.yml as a lightweight, preemptible, docs-ignoring primary check", () => {
    const workflow = readWorkflow("check.yml");

    expect(workflow.name).toBe("check");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.on).sort()).toEqual([
      "pull_request",
      "push",
      "workflow_dispatch",
    ]);

    const expectedIgnoredPaths = ["**/*.md", "docs/**", "LICENSE", ".github/ISSUE_TEMPLATE/**"];
    for (const eventName of ["push", "pull_request"] as const) {
      const trigger = workflow.on[eventName] as TriggerConfig;
      expect(trigger.branches).toEqual(["main"]);
      expect(trigger["branches-ignore"]).toBeUndefined();
      expect(trigger["paths-ignore"]).toEqual(expectedIgnoredPaths);
    }

    expect(workflow.concurrency.group).toContain("github.event.pull_request.number || github.ref");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(true);

    expect(Object.keys(workflow.jobs)).toEqual(["check"]);
    const checkJob = workflow.jobs.check!;
    expect(checkJob.permissions).toBeUndefined();
    expect(checkJob["runs-on"]).toBe("ubuntu-latest");
    expect(checkJob["timeout-minutes"]).toBe(20);
    expect(checkJob.steps.some((step) => usesAction(step, "actions/checkout"))).toBe(true);
    const setupNode = checkJob.steps.find((step) => usesAction(step, "actions/setup-node"));
    expect(setupNode?.with?.["node-version-file"]).toBe(".node-version");
    expect(setupNode?.with?.cache).toBe("npm");

    const runs = checkJob.steps.map((step) => step.run ?? "");
    expect(runs).toContain("npm ci");
    expect(runs).toContain("npm run check");
    expect(runs).toContain("npm run typecheck:build");
    expect(runs).toContain("shellcheck -S warning scripts/install.sh cli/folio");
  });

  it("moves node-floor and windows checks into a read-only, staggered compat-nightly workflow", () => {
    const workflow = readWorkflow("compat-nightly.yml");
    const dockerNightly = readWorkflow("docker-nightly.yml");

    expect(workflow.name).toBe("compat-nightly");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.on.push).toBeUndefined();
    expect(workflow.on.pull_request).toBeUndefined();

    const schedule = workflow.on.schedule as Array<{ cron: string }>;
    expect(schedule).toHaveLength(1);
    const compatCron = schedule[0]!.cron;
    const dockerCron = (dockerNightly.on.schedule as Array<{ cron: string }>)[0]!.cron;
    expect(compatCron).toBe("37 18 * * *");
    expect(compatCron).not.toBe(dockerCron);
    expect(Math.abs(dailyCronMinutes(dockerCron) - dailyCronMinutes(compatCron))).toBeGreaterThanOrEqual(30);

    expect(workflow.concurrency.group).toContain("compat-nightly");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(true);
    expect(Object.keys(workflow.jobs).sort()).toEqual(["node-floor", "windows"]);

    const nodeFloor = workflow.jobs["node-floor"]!;
    expect(nodeFloor.permissions).toBeUndefined();
    expect(nodeFloor["runs-on"]).toBe("ubuntu-latest");
    expect(nodeFloor["timeout-minutes"]).toBe(20);
    expect(nodeFloor.steps.some((step) => usesAction(step, "actions/checkout"))).toBe(true);
    const nodeFloorSetup = nodeFloor.steps.find((step) => usesAction(step, "actions/setup-node"));
    expect(nodeFloorSetup?.with?.["node-version"]).toBe("22.14");
    expect(nodeFloorSetup?.with?.cache).toBe("npm");
    expect(nodeFloor.steps.map((step) => step.run ?? "")).toContain("npm ci");
    expect(nodeFloor.steps.map((step) => step.run ?? "")).toContain("npm run check");

    const windows = workflow.jobs.windows!;
    expect(windows.permissions).toBeUndefined();
    expect(windows["runs-on"]).toBe("windows-latest");
    expect(windows["timeout-minutes"]).toBe(30);
    expect(windows.steps.some((step) => usesAction(step, "actions/checkout"))).toBe(true);
    const windowsSetup = windows.steps.find((step) => usesAction(step, "actions/setup-node"));
    expect(windowsSetup?.with?.["node-version-file"]).toBe(".node-version");
    expect(windowsSetup?.with?.cache).toBe("npm");

    const windowsRuns = windows.steps.map((step) => step.run ?? "");
    expect(windowsRuns).toContain("npm ci --include=dev --include=optional --ignore-scripts");
    expect(windowsRuns).toContain("npm run check:arch");
    expect(windowsRuns).toContain("npm run typecheck");
    expect(windowsRuns).toContain("npm run build");

    const vitestRun = windowsRuns.find((cmd) => cmd.startsWith("npx vitest run")) ?? "";
    for (const testFile of [
      "tests/windows-site.test.ts",
      "tests/windows-paseo-install.test.ts",
      "tests/paseo-sdk-contract.test.ts",
      "tests/contract-db-schema.test.ts",
      "tests/contract-mcp-tools.test.ts",
      "tests/contract-routes.test.ts",
      "tests/env-contract.test.ts",
      "tests/mcp-stdio.test.ts",
      "tests/cli-thin.test.ts",
      "tests/app-version.test.ts",
    ]) {
      expect(vitestRun).toContain(testFile);
    }

    expect(windowsRuns).toContain("pwsh -NoProfile -File tests/windows-command-conflicts.ps1");
    expect(windowsRuns).toContain("powershell -NoProfile -File tests/windows-install.ps1");
  });

  it("adds a read-only, path-filtered docker-check workflow that never pushes to GHCR", () => {
    const raw = readWorkflowRaw("docker-check.yml");
    const workflow = parse(raw) as WorkflowDoc;

    expect(workflow.name).toBe("docker-check");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.on).sort()).toEqual([
      "pull_request",
      "push",
      "workflow_dispatch",
    ]);
    expect(workflow.on.schedule).toBeUndefined();

    const expectedPaths = [
      "Dockerfile",
      ".dockerignore",
      "docker-compose.yml",
      "tsconfig.build.json",
      ".github/workflows/docker-check.yml",
    ];
    for (const eventName of ["push", "pull_request"] as const) {
      const trigger = workflow.on[eventName] as TriggerConfig;
      expect(trigger.branches).toEqual(["main"]);
      expect(trigger.paths).toEqual(expectedPaths);
    }

    expect(workflow.concurrency.group).toContain("github.event.pull_request.number || github.ref");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(true);

    expect(Object.keys(workflow.jobs)).toEqual(["docker"]);
    const dockerJob = workflow.jobs.docker!;
    expect(dockerJob.permissions).toBeUndefined();
    expect(dockerJob["runs-on"]).toBe("ubuntu-latest");
    expect(dockerJob["timeout-minutes"]).toBe(15);
    expect(dockerJob.steps.some((step) => usesAction(step, "actions/checkout"))).toBe(true);
    expect(dockerJob.steps.some((step) => usesAction(step, "docker/setup-buildx-action"))).toBe(true);

    const buildStep = dockerJob.steps.find((step) =>
      usesAction(step, "docker/build-push-action"),
    );
    expect(buildStep).toBeDefined();
    expect(buildStep?.with?.context).toBe(".");
    expect(buildStep?.with?.load).toBe(true);
    expect(buildStep?.with?.push).not.toBe(true);
    expect(buildStep?.with?.tags).toBe("folio:ci");
    expect(buildStep?.with?.["cache-from"]).toBe("type=gha,scope=docker-check");
    expect(buildStep?.with?.["cache-to"]).toBe("type=gha,mode=max,scope=docker-check");

    expect(dockerJob.steps.some((step) => usesAction(step, "docker/login-action"))).toBe(false);
    expect(raw).not.toContain("ghcr.io");
    expect(raw).not.toContain("push-by-digest=true");

    const smokeStep = dockerJob.steps.find((step) => step.run?.includes("/health"));
    expect(smokeStep?.run).toContain("DESK_DEMO=1");
    expect(smokeStep?.run).toContain("DESK_DATA_DIR=/data/demo");
    expect(smokeStep?.run).toContain("version mismatch");
    expect(smokeStep?.run).toContain("trap ");
  });

  it("groups and throttles github-actions Dependabot updates monthly while preserving npm rules", () => {
    const config = readDependabot();
    expect(config.version).toBe(2);

    const actionsUpdate = config.updates.find(
      (entry) => entry["package-ecosystem"] === "github-actions",
    );
    expect(actionsUpdate).toBeDefined();
    expect(actionsUpdate?.directory).toBe("/");
    expect(actionsUpdate?.schedule).toEqual({ interval: "monthly" });
    expect(actionsUpdate?.schedule.day).toBeUndefined();
    expect(actionsUpdate?.["open-pull-requests-limit"]).toBeGreaterThanOrEqual(1);
    expect(actionsUpdate?.["open-pull-requests-limit"]).toBeLessThanOrEqual(2);
    expect(actionsUpdate?.groups?.["github-actions"]?.patterns).toContain("*");

    const npmUpdate = config.updates.find((entry) => entry["package-ecosystem"] === "npm");
    expect(npmUpdate).toBeDefined();
    expect(npmUpdate?.directory).toBe("/");
    expect(npmUpdate?.schedule).toEqual({ interval: "weekly", day: "monday" });
    const ignored = (npmUpdate?.ignore ?? []).map((entry) => entry["dependency-name"]);
    expect(ignored).toContain("@getpaseo/client");
    expect(ignored).toContain("@getpaseo/protocol");
    expect(npmUpdate?.groups?.["dev-dependencies"]).toEqual({
      "dependency-type": "development",
      "update-types": ["minor", "patch"],
    });
  });
});
