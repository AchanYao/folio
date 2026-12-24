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
  needs?: string | string[];
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: {
      include?: Array<{ platform: string; arch: string; runner: string }>;
    };
  };
  steps: WorkflowStep[];
}

interface WorkflowDoc {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, WorkflowJob>;
}

function readWorkflow(file: string): WorkflowDoc {
  const raw = readFileSync(path.join(root, ".github", "workflows", file), "utf8");
  return parse(raw) as WorkflowDoc;
}

describe("docker-nightly workflow contract", () => {
  it("triggers only on daily schedule and manual workflow_dispatch", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    expect(workflow.name).toBe("docker-nightly");
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.push).toBeUndefined();

    const schedule = workflow.on.schedule as Array<{ cron: string }>;
    expect(schedule).toHaveLength(1);
    expect(schedule[0]?.cron).toBe("17 19 * * *");
  });

  it("uses least-privilege permissions and queued non-canceling concurrency", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.build?.permissions).toEqual({ contents: "read", packages: "write" });
    expect(workflow.jobs.merge?.permissions).toEqual({ contents: "read", packages: "write" });
    expect(workflow.concurrency.group).toBe("docker-nightly");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  });

  it("guards against running on non-main refs before building", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    const steps = workflow.jobs.build?.steps ?? [];
    const guardIndex = steps.findIndex(
      (step) => step.run?.includes("refs/heads/main") && step.env?.GITHUB_REF === "${{ github.ref }}",
    );
    const buildIndex = steps.findIndex((step) => step.uses === "docker/build-push-action@v6");
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(guardIndex).toBeLessThan(buildIndex);
  });

  it("builds natively for amd64 and arm64 with fail-fast disabled and scoped caches", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    const build = workflow.jobs.build;
    expect(build?.["timeout-minutes"]).toBe(25);
    expect(build?.strategy?.["fail-fast"]).toBe(false);
    expect(build?.strategy?.matrix?.include).toEqual([
      { platform: "linux/amd64", arch: "amd64", runner: "ubuntu-latest" },
      { platform: "linux/arm64", arch: "arm64", runner: "ubuntu-24.04-arm" },
    ]);

    const buildPushSteps = build?.steps.filter((step) => step.uses === "docker/build-push-action@v6") ?? [];
    expect(buildPushSteps).toHaveLength(2);
    for (const step of buildPushSteps) {
      expect(step.with?.platforms).toBe("${{ matrix.platform }}");
      expect(step.with?.provenance).toBe(false);
      expect(step.with?.sbom).toBe(false);
      expect(step.with?.["cache-from"]).toBe("type=gha,scope=docker-nightly-${{ matrix.arch }}");
    }
    expect(buildPushSteps[0]?.with?.["cache-to"]).toBe(
      "type=gha,mode=max,scope=docker-nightly-${{ matrix.arch }}",
    );
  });

  it("verifies /health and package version before logging in to GHCR or pushing by digest", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    const steps = workflow.jobs.build?.steps ?? [];

    const smokeIndex = steps.findIndex(
      (step) => step.run?.includes("/health") && step.run?.includes("version mismatch"),
    );
    const loginIndex = steps.findIndex((step) => step.uses === "docker/login-action@v3");
    const pushIndex = steps.findIndex(
      (step) =>
        step.uses === "docker/build-push-action@v6"
        && String(step.with?.outputs ?? "").includes("push-by-digest=true"),
    );
    const uploadIndex = steps.findIndex((step) => step.uses === "actions/upload-artifact@v4");

    expect(smokeIndex).toBeGreaterThanOrEqual(0);
    expect(loginIndex).toBeGreaterThan(smokeIndex);
    expect(pushIndex).toBeGreaterThan(loginIndex);
    expect(uploadIndex).toBeGreaterThan(pushIndex);

    const smokeStep = steps[smokeIndex]!;
    expect(smokeStep.run).toContain("DESK_DEMO=1");
    expect(smokeStep.run).toContain("DESK_DATA_DIR=/data/demo");
    expect(smokeStep.run).toContain("trap cleanup EXIT");
    expect(smokeStep.run).toContain("docker logs");

    const loginStep = steps[loginIndex]!;
    expect(loginStep.with?.registry).toBe("ghcr.io");
    expect(loginStep.with?.password).toBe("${{ secrets.GITHUB_TOKEN }}");

    const pushStep = steps[pushIndex]!;
    expect(String(pushStep.with?.outputs)).toContain("name-canonical=true");
    expect(String(pushStep.with?.outputs)).toContain("push=true");
  });

  it("lowercases the repository name and never passes raw github.repository to outputs or imagetools", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    for (const jobName of ["build", "merge"] as const) {
      const resolveStep = workflow.jobs[jobName]?.steps.find((step) => step.id === "vars");
      expect(resolveStep?.run).toContain("tr '[:upper:]' '[:lower:]'");
      expect(resolveStep?.run).toContain("ghcr.io/${lower_repo}");
    }

    const pushStep = workflow.jobs.build?.steps.find((step) => step.id === "push");
    expect(String(pushStep?.with?.outputs ?? "")).not.toContain("github.repository");
    expect(String(pushStep?.with?.outputs ?? "")).toContain("${{ steps.vars.outputs.image }}");

    const mergeStep = workflow.jobs.merge?.steps.find((step) =>
      step.run?.includes("imagetools create"),
    );
    expect(mergeStep?.run).not.toContain("github.repository");
    expect(mergeStep?.env?.IMAGE).toBe("${{ steps.vars.outputs.image }}");
  });

  it("merges only after both builds pass, publishes nightly tags with OCI index annotations, and inspects both platforms", () => {
    const workflow = readWorkflow("docker-nightly.yml");
    const merge = workflow.jobs.merge;
    expect(merge?.needs).toBe("build");
    expect(merge?.["runs-on"]).toBe("ubuntu-latest");
    expect(merge?.["timeout-minutes"]).toBe(10);

    const downloadStep = merge?.steps.find((step) => step.uses === "actions/download-artifact@v4");
    expect(downloadStep?.with?.pattern).toBe("digest-*");
    expect(downloadStep?.with?.path).toBe("/tmp/digests");
    expect(downloadStep?.with?.["merge-multiple"]).toBe(true);

    for (const jobName of ["build", "merge"] as const) {
      const metaStep = workflow.jobs[jobName]?.steps.find(
        (step) => step.uses === "docker/metadata-action@v5",
      );
      const tags = String(metaStep?.with?.tags ?? "");
      expect(tags).toContain("type=raw,value=nightly");
      expect(tags).toContain("type=sha,prefix=nightly-,format=short");
      expect(tags).not.toContain("value=latest");
    }

    const mergeStep = merge?.steps.find((step) => step.run?.includes("imagetools create"));
    const script = mergeStep?.run ?? "";
    expect(script).toContain("args=(buildx imagetools create)");
    expect(script).toContain('docker "${args[@]}"');
    expect(script).toContain("index:org.opencontainers.image.source=");
    expect(script).toContain("index:org.opencontainers.image.revision=");
    expect(script).toContain("index:org.opencontainers.image.version=");
    expect(script).toContain("imagetools inspect");
    expect(script).toContain("linux/amd64");
    expect(script).toContain("linux/arm64");
    expect(script).toContain("$GITHUB_STEP_SUMMARY");
  });

  it("keeps check.yml read-only and leaves docker-compose.yml and Dockerfile defaults intact", () => {
    const checkWorkflow = readWorkflow("check.yml");
    expect(checkWorkflow.permissions).toEqual({ contents: "read" });

    const compose = parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8")) as {
      services: { folio: { build?: string; image?: string; ports?: unknown } };
    };
    expect(compose.services.folio.build).toBe(".");
    expect(compose.services.folio.image).toBe("folio:local");
    expect(compose.services.folio.ports).toBeUndefined();

    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM node:24-bookworm-slim AS build");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain("HEALTHCHECK");
  });
});
