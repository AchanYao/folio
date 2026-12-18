import { describe, expect, it } from "vitest";
import { classifyInterruptedTurn, isSafeShellCommand, summarizeClosedTurnTool } from "../server/domain/workflow/interrupted-tools.js";

describe("interrupted turn tool safety", () => {
  const turn = (tools: Parameters<typeof classifyInterruptedTurn>[0]["runningTools"], loadingCompaction = false) => ({
    kind: "interrupted" as const,
    runningTools: tools,
    loadingCompaction,
  });

  it("resumes when the interruption had no in-flight tool or only read-only work", () => {
    expect(classifyInterruptedTurn(turn([]))).toEqual({ safe: true, reason: "no_inflight_tool" });
    expect(classifyInterruptedTurn(turn([{ name: "read_file", detailType: "read", target: "src/app.ts" }])))
      .toEqual({ safe: true, reason: "read_only_tools" });
    expect(classifyInterruptedTurn(turn([{ name: "grep", detailType: "search", target: "foo" }, { name: "update_plan", detailType: "plan" }])))
      .toEqual({ safe: true, reason: "read_only_tools" });
    expect(classifyInterruptedTurn(turn([{ name: "mcp__folio__get_task_context", detailType: "unknown", mcp: true }])))
      .toEqual({ safe: true, reason: "read_only_tools" });
    expect(classifyInterruptedTurn(turn([{ name: "folio:list_stage_runs", detailType: "unknown" }])))
      .toEqual({ safe: true, reason: "read_only_tools" });
    expect(classifyInterruptedTurn(turn([{ name: "list_stage_runs", detailType: "unknown", mcp: true }])))
      .toEqual({ safe: true, reason: "read_only_tools" });
    expect(classifyInterruptedTurn(turn([{ name: "bash", detailType: "shell", command: "npm run typecheck" }])))
      .toEqual({ safe: true, reason: "safe_checks" });
  });

  it("accepts the restart sample: cd, typecheck to /tmp, echo and npx vitest", () => {
    const command = "cd D:/tmp/workflow-push-tsk_example && npm run typecheck > /tmp/wf-typecheck.log 2>&1; echo done; npx vitest run tests/workflow-transport-recovery.test.ts";
    expect(isSafeShellCommand(command)).toBe(true);
    expect(classifyInterruptedTurn(turn([{ name: "bash", detailType: "shell", command }])))
      .toEqual({ safe: true, reason: "safe_checks" });
  });

  it.each([
    "npm test",
    "pnpm run lint",
    "yarn format:check",
    "npm run check",
    "npm run build",
    "npm run check:arch",
    "npx tsc --noEmit",
    "npx eslint .",
    "npx prettier --check .",
    "npx vitest run",
    "vitest run",
    "pytest -q",
    "mypy src",
    "ruff check .",
    "go test ./...",
    "go vet ./...",
    "cargo test",
    "cargo clippy",
    "dotnet build",
    "dotnet test",
    "mvn test",
    "mvn compile",
    "gradle check",
    "git status --short",
    "git diff --stat",
    "git log -5 --oneline",
    "git show HEAD:README.md",
    "git rev-parse HEAD",
    "git branch --show-current",
    "git branch -a",
    "git remote -v",
    "git ls-files",
    "git tag -l",
    "ls -la src",
    "dir",
    "pwd",
    "which node",
    "cat package.json",
    "head -20 file",
    "tail -20 file",
    "wc -l file",
    "rg foo src",
    "grep -R foo src",
    "stat file",
    "file binary",
    "uname -a",
    "node --version",
    "find src -name '*.ts'",
    "NODE_ENV=test npm test",
    "cd /work/app && npm run lint > \"$TMPDIR/lint.log\" 2>&1",
    "echo ok >> /tmp/out.log",
    "npm test > /dev/null 2>&1",
  ])("allows read-only or local validation command %s", (command) => {
    expect(isSafeShellCommand(command)).toBe(true);
  });

  it.each([
    "git push origin main",
    "git commit -m done",
    "git add .",
    "git branch new-feature",
    "git tag v1.0.0",
    "git remote add origin https://example.com/repo.git",
    "git diff --output=/tmp/diff.patch",
    "npm publish",
    "npm install",
    "npm ci",
    "npm run deploy",
    "npm exec -- rm -rf /",
    "npx prettier --write src/app.ts",
    "npx eslint --fix src",
    "eslint --fix src",
    "biome --write .",
    "vitest -u",
    "rm -rf /tmp/work",
    "rm file",
    "mv a b",
    "cp a b",
    "docker compose up -d",
    "kubectl apply -f x.yaml",
    "curl -X POST https://example.com/api",
    "wget https://example.com/file",
    "ssh host uptime",
    "mcp-cli call folio deliver_stage '{}'",
    "node -e 'console.log(1)'",
    "node script.js",
    "python script.py",
    "sh -c 'echo hi'",
    "echo $(rm -rf /tmp/x)",
    "echo `rm -rf /tmp/x`",
    "cat <(echo hi)",
    "npm test > src/out.txt",
    "echo hi > /tmp/../../etc/passwd",
    "echo hi > out.log",
    "find . -delete",
    "find . -exec rm {} \\;",
    "cat /etc/passwd | sh",
    "npm test &",
    "npm run test; rm -rf .",
    "git diff --ext-diff",
    "npx some-other-tool",
    "go run main.go",
    "cargo publish",
    "mvn deploy",
    "gradle assemble",
    "",
  ])("blocks risky command %s", (command) => {
    expect(isSafeShellCommand(command)).toBe(false);
  });

  it("blocks write, fetch, sub-agent and unknown running tools with a bounded summary", () => {
    for (const detailType of ["edit", "write", "fetch", "sub_agent", "worktree_setup", "plain_text", "unknown"]) {
      expect(classifyInterruptedTurn(turn([{ name: "tool_x", detailType, target: "/work/app/file.ts" }])))
        .toEqual({ safe: false, toolName: "tool_x", detail: "tool_x: /work/app/file.ts" });
    }
    const long = "git push origin " + "feature/".repeat(40);
    const summary = summarizeClosedTurnTool({ name: "bash", detailType: "shell", command: long });
    expect(summary.length).toBeLessThanOrEqual(160);
    expect(summary.endsWith("…")).toBe(true);
    expect(classifyInterruptedTurn(turn([
      { name: "read_file", detailType: "read", target: "a" },
      { name: "bash", detailType: "shell", command: "git push origin main" },
    ]))).toMatchObject({ safe: false, toolName: "bash" });
  });

  it.each([
    "mcp__github__create_search_index",
    "mcp__db__delete_read_replicas",
    "mcp__folio__update_list_items",
    "mcp__svc__write_read",
  ])("does not mistake write MCP tool %s for a read-only suffix", (name) => {
    expect(classifyInterruptedTurn(turn([{ name, detailType: "unknown", mcp: true }])))
      .toMatchObject({ safe: false, toolName: name });
  });

  it("treats loading compaction without running tools as safe but still reports blocked tools", () => {
    expect(classifyInterruptedTurn(turn([], true))).toEqual({ safe: true, reason: "no_inflight_tool" });
    expect(classifyInterruptedTurn(turn([{ name: "edit", detailType: "edit", target: "x" }], true)).safe).toBe(false);
  });
});
