import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error ESM script without .d.ts declarations
import { checkHygiene } from "../scripts/check-hygiene.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "check-hygiene.mjs");

type HygieneViolation = {
  ruleId: string;
  file: string;
  line: number;
  message: string;
};

type HygieneResult = {
  ok: boolean;
  filesScanned: number;
  violations: HygieneViolation[];
  errors: string[];
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(base: string, rel: string, content: string | Buffer): string {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.FOLIO_HYGIENE_LOCAL_RULES;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

// Runtime string builders keep this test file itself free of literal violations.
const stageD1 = ["D", "U1"].join("-");
const stageD2a = ["D", "U2a"].join("-");
const stageBatch = ["B1", "B2"].join("\u2192");
const stageZhAlpha = ["\u9636\u6bb5 ", "A", "-1"].join("");
const stageZhBeta = ["\u9636\u6bb5 ", "B", "-U2"].join("");
const markerB1 = ["[", "B", "1]"].join("");
const markerI3 = ["[", "I", "3]"].join("");
const markerP1 = ["[", "P", "1]"].join("");
const markerR2 = ["[", "R", "2]"].join("");
const markerMulti = ["[", "B", "1, ", "B", "2]"].join("");
const markerSlash = ["[", "B", "1/", "I", "2]"].join("");
const markerReReview = ["\u590d", "\u5ba1 #3"].join("");
const fakeUser = ["zqx", "sample", "user"].join("");
const fakeUnixPath = ["", "Users", fakeUser, "proj", "app.ts"].join("/");
const fakeLinuxPath = ["", "home", fakeUser, "work"].join("/");
const fakeFileUrl = ["file://", fakeUnixPath].join("");
const fakeWinPath = ["C:", "Users", fakeUser, "src", "index.ts"].join("\\");
const specBase = ["WORKFLOW", "SPEC"].join("-");
const specMd = `${specBase}.md`;
const specArchive = `${specBase}-archive.md`;
const privateDesignReadme = ["product", "design/README.md"].join("-");
const privateDesignDoc = ["product", "design/01-overview.md"].join("-");
const privateDesignUpper = ["product", "design/ARCH-NOTES.md"].join("-");
const privateBaselineTag = ["[\u5f85\u5b9e\u73b0", "\u00b7", "\u6743\u5a01\u57fa\u7ebf]"].join(" ");

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-hygiene built-in rules", () => {
  it("flags internal stage codes and allows normal stage labels", () => {
    const root = makeTempDir("folio-hyg-stage-");
    writeFile(
      root,
      "tests/sample.test.ts",
      [
        `const a = "${stageD1}";`,
        `const b = "${stageD2a}";`,
        `const c = "${stageBatch}";`,
        `const d = "${stageZhAlpha}";`,
        `const e = "${stageZhBeta}";`,
        'const ok1 = "\u9636\u6bb5 1";',
        'const ok2 = "Stage 1";',
        'const ok3 = "\u9636\u6bb5 A";',
        'const ok4 = "unified composer";',
        "",
      ].join("\n"),
    );

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual([]);
    const hits = res.violations.filter((v) => v.ruleId === "hygiene:stage-code");
    expect(hits.map((v) => `${v.file}:${v.line}`)).toEqual([
      "tests/sample.test.ts:1",
      "tests/sample.test.ts:2",
      "tests/sample.test.ts:3",
      "tests/sample.test.ts:4",
      "tests/sample.test.ts:5",
    ]);
    expect(hits[0]?.message).toContain("hygiene:stage-code: tests/sample.test.ts:1");
  });

  it("flags internal review markers while allowing normal reject-count UI text", () => {
    const root = makeTempDir("folio-hyg-review-");
    writeFile(
      root,
      "client/src/styles/sample.css",
      [
        `/* ${markerB1} */`,
        `/* ${markerI3} */`,
        `/* ${markerP1} */`,
        `/* ${markerR2} */`,
        `/* ${markerMulti} */`,
        `/* ${markerSlash} */`,
        `/* ${markerReReview} */`,
        '/* \u5386\u53f2\u6253\u56de 2 \u6b21 */',
        "/* [AC3] [INFO] [1] */",
        "",
      ].join("\n"),
    );

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    const hits = res.violations.filter((v) => v.ruleId === "hygiene:review-marker");
    expect(hits.map((v) => v.line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("flags non-placeholder home paths without echoing the captured username", () => {
    const root = makeTempDir("folio-hyg-home-");
    writeFile(
      root,
      "docs/guide.md",
      [
        `Unix: ${fakeUnixPath}`,
        `Linux: ${fakeLinuxPath}`,
        `URL: ${fakeFileUrl}`,
        `Win: ${fakeWinPath}`,
        "OK dev: /Users/dev/project",
        "OK demo: C:\\Users\\demo\\project",
        "OK ubuntu: /home/ubuntu/app",
        "OK alice: /Users/alice/notes",
        "OK runner: /home/runner/work",
        "OK dot-ellipsis: /Users/...",
        "OK dot-dir: /home/.folio/config",
        "",
      ].join("\n"),
    );

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    const hits = res.violations.filter((v) => v.ruleId === "hygiene:home-path");
    expect(hits.map((v) => v.line)).toEqual([1, 2, 3, 4]);
    for (const hit of hits) {
      expect(hit.message).not.toContain(fakeUser);
      expect(hit.message).toContain("/Users/dev");
    }
  });

  it("flags private spec references and allows public docs", () => {
    const root = makeTempDir("folio-hyg-spec-");
    writeFile(
      root,
      "docs/notes.md",
      [
        `See ${specBase}`,
        `See ${specMd}`,
        `See ${specArchive}`,
        `See ${privateDesignReadme}`,
        `See ${privateDesignDoc}`,
        `See ${privateDesignUpper}`,
        `Status: ${privateBaselineTag}`,
        "Public: docs/DESIGN.md and README.md",
        "",
      ].join("\n"),
    );

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    const hits = res.violations.filter((v) => v.ruleId === "hygiene:private-spec-ref");
    expect(hits.map((v) => v.line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("check-hygiene scan exclusions and line-level ignores", () => {
  it("skips excluded dirs, generated/env/binary files, NUL files, and symlinks while scanning .env.example", () => {
    const root = makeTempDir("folio-hyg-scope-");
    const outside = makeTempDir("folio-hyg-outside-");
    writeFile(outside, "leak.txt", `${stageD1}\n`);

    writeFile(root, ".git/config", `${stageD1}\n`);
    writeFile(root, "node_modules/pkg/index.js", `${stageD1}\n`);
    writeFile(root, "dist/app.js", `${stageD1}\n`);
    writeFile(root, "cli/dist/folio-thin.mjs", `${stageD1}\n`);
    writeFile(root, "data/state.txt", `${stageD1}\n`);
    writeFile(root, "coverage/report.txt", `${stageD1}\n`);
    writeFile(root, ".codegraph/index.json", `${stageD1}\n`);
    writeFile(root, ".agents/note.md", `${stageD1}\n`);
    writeFile(root, "CHANGELOG.md", `${stageD1}\n`);
    writeFile(root, "package-lock.json", `${stageD1}\n`);
    writeFile(root, ".env", `${stageD1}\n`);
    writeFile(root, ".env.local", `${stageD1}\n`);
    writeFile(root, "HANDOFF.md", `${stageD1}\n`);
    writeFile(root, "local.sqlite", `${stageD1}\n`);
    writeFile(root, "local.sqlite-wal", `${stageD1}\n`);
    writeFile(root, "app.log", `${stageD1}\n`);
    writeFile(root, "assets/icon.png", `${stageD1}\n`);
    writeFile(root, "docs/nul.bin", Buffer.from(`abc\0${stageD1}\n`));
    fs.symlinkSync(path.join(outside, "leak.txt"), path.join(root, "linked.txt"));

    // .env.example MUST be scanned
    writeFile(root, ".env.example", `EXAMPLE=${stageD1}\n`);

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    expect(res.violations.map((v) => `${v.file}:${v.line}`)).toEqual([".env.example:1"]);

    // Git worktrees store .git as a pointer file containing an absolute path.
    const wtRoot = makeTempDir("folio-hyg-worktree-");
    writeFile(wtRoot, ".git", `gitdir: ${fakeUnixPath}/.git/worktrees/wt1\n`);
    writeFile(wtRoot, "src/ok.ts", "export const ok = true;\n");
    const wtRes = checkHygiene(wtRoot, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(wtRes.ok).toBe(true);
    expect(wtRes.violations).toEqual([]);
  });

  it("supports line-level ignore directives with optional rule IDs and forbids file-level ignores", () => {
    const root = makeTempDir("folio-hyg-ignore-");
    writeFile(
      root,
      "src/a.ts",
      [
        "// folio-hygiene-ignore-file",
        `const kept1 = "${stageD1}"; // folio-hygiene-ignore`,
        `const kept2 = "${stageD1}"; /* folio-hygiene-ignore: hygiene:stage-code */`,
        "// folio-hygiene-ignore-next-line: hygiene:review-marker",
        `const kept3 = "${markerB1}";`,
        "// folio-hygiene-ignore-next-line: hygiene:review-marker",
        `const caught1 = "${stageD1}";`,
        `const caught2 = "${stageD1}"; // folio-hygiene-ignore: not-a-rule`,
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "docs/a.md",
      [
        "<!-- folio-hygiene-ignore-next-line: hygiene:private-spec-ref -->",
        `Allowed: ${specMd}`,
        `Caught: ${specMd}`,
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "scripts/a.sh",
      [
        `# folio-hygiene-ignore: hygiene:home-path`,
        `echo ${fakeUnixPath} # folio-hygiene-ignore: hygiene:home-path`,
        "",
      ].join("\n"),
    );

    const res = checkHygiene(root, { disableDefaultLocalRules: true }) as HygieneResult;
    expect(res.ok).toBe(false);
    expect(res.violations.map((v) => `${v.file}:${v.line}:${v.ruleId}`)).toEqual([
      "docs/a.md:3:hygiene:private-spec-ref",
      "src/a.ts:7:hygiene:stage-code",
      "src/a.ts:8:hygiene:stage-code",
    ]);
  });
});

describe("check-hygiene local private rules", () => {
  it("degrades smoothly when no local rules exist and isolates homeDir", () => {
    const root = makeTempDir("folio-hyg-clean-");
    const home = makeTempDir("folio-hyg-home-empty-");
    writeFile(root, "src/clean.ts", "export const ok = true;\n");

    const res = checkHygiene(root, { homeDir: home }) as HygieneResult;
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.errors).toEqual([]);
  });

  it("loads auto-discovered repo and homeDir private rules, applies excludePaths, and redacts matches", () => {
    const root = makeTempDir("folio-hyg-local-");
    const home = makeTempDir("folio-hyg-home-");
    const secretHost = ["alpha", "host", "99"].join("-");
    const secretDomain = ["corp", "internal", "example"].join(".");

    writeFile(
      root,
      ".folio-hygiene.local.json",
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "private-host",
            terms: [`${secretHost}.box`, "literal+(esc)"],
            caseSensitive: false,
            hint: "Use a neutral host placeholder.",
          },
        ],
      }),
    );
    writeFile(
      home,
      ".folio/hygiene-private.json",
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "internal-domain",
            patterns: [`\\b${secretDomain.replace(/\./g, "\\.")}\\b`],
            flags: "i",
            hint: "Use example.test instead.",
            excludePaths: ["docs/allowed"],
          },
        ],
      }),
    );

    writeFile(root, "src/a.ts", `const h = "${secretHost.toUpperCase()}.box";\n`);
    writeFile(root, "src/b.ts", 'const x = "literal+(esc)";\n');
    writeFile(root, "src/c.ts", `const d = "https://${secretDomain}";\n`);
    writeFile(root, "docs/allowed/note.md", `https://${secretDomain}\n`);

    const res = checkHygiene(root, { homeDir: home }) as HygieneResult;
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual([]);
    expect(res.violations.map((v) => `${v.file}:${v.line}:${v.ruleId}`)).toEqual([
      "src/a.ts:1:hygiene:local:private-host",
      "src/b.ts:1:hygiene:local:private-host",
      "src/c.ts:1:hygiene:local:internal-domain",
    ]);

    const combined = res.violations.map((v) => v.message).join("\n");
    expect(combined).not.toContain(secretHost);
    expect(combined).not.toContain("literal+(esc)");
    expect(combined).not.toContain(secretDomain);
    expect(combined).toContain("Use a neutral host placeholder.");
    expect(combined).toContain("Use example.test instead.");
  });

  it("supports caseSensitive terms and deduplicates identical realpaths", () => {
    const root = makeTempDir("folio-hyg-dedup-");
    const home = makeTempDir("folio-hyg-home-dedup-");
    const token = ["Case", "Sensitive", "Term"].join("");
    const rulesFile = writeFile(
      root,
      ".folio-hygiene.local.json",
      JSON.stringify({
        version: 1,
        rules: [{ id: "case-rule", terms: [token], caseSensitive: true, hint: "neutral" }],
      }),
    );
    writeFile(root, "src/t.ts", `const a = "${token.toLowerCase()}";\nconst b = "${token}";\n`);

    const res = checkHygiene(root, {
      homeDir: home,
      localRulePaths: [rulesFile],
    }) as HygieneResult;
    expect(res.ok).toBe(false);
    expect(res.violations.map((v) => `${v.file}:${v.line}`)).toEqual(["src/t.ts:2"]);
  });

  it("fails closed on missing explicit rules, bad JSON, and invalid schema without leaking contents", () => {
    const root = makeTempDir("folio-hyg-err-");
    const home = makeTempDir("folio-hyg-home-err-");
    const secretWord = ["ultra", "private", "needle"].join("_");
    writeFile(root, "src/ok.ts", "export const v = 1;\n");

    const missing = runCli([
      "--root", root,
      "--no-local-rules",
      "--local-rules", path.join(root, "does-not-exist.json"),
    ]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("does-not-exist.json");

    const badJsonPath = writeFile(root, "bad.json", `{"secret":"${secretWord}",`);
    const badJson = runCli(["--root", root, "--no-local-rules", "--local-rules", badJsonPath]);
    expect(badJson.status).toBe(1);
    expect(badJson.stderr).not.toContain(secretWord);

    const badSchemaPath = writeFile(
      root,
      "bad-schema.json",
      JSON.stringify({
        version: 2,
        rules: [
          { id: "BAD ID", terms: [] },
          { id: "bad-flags", patterns: [`(${secretWord}`], flags: "g" },
        ],
      }),
    );
    const badSchema = runCli(["--root", root, "--no-local-rules", "--local-rules", badSchemaPath]);
    expect(badSchema.status).toBe(1);
    expect(badSchema.stderr).not.toContain(secretWord);

    const envMissing = runCli(["--root", root, "--no-local-rules"], {
      FOLIO_HYGIENE_LOCAL_RULES: path.join(root, "env-missing.json"),
    });
    expect(envMissing.status).toBe(1);

    const envBlank = runCli(["--root", root, "--no-local-rules"], {
      FOLIO_HYGIENE_LOCAL_RULES: "   ",
    });
    expect(envBlank.status).toBe(0);

    // Implicit invalid file must also fail closed
    writeFile(home, ".folio/hygiene-private.json", "{broken");
    const implicitBad = checkHygiene(root, { homeDir: home }) as HygieneResult;
    expect(implicitBad.ok).toBe(false);
    expect(implicitBad.errors.length).toBeGreaterThan(0);
  });

  it("supports --no-local-rules and rejects unknown or incomplete CLI flags", () => {
    const root = makeTempDir("folio-hyg-cli-");
    const word = ["hidden", "alias", "42"].join("-");
    writeFile(
      root,
      ".folio-hygiene.local.json",
      JSON.stringify({
        version: 1,
        rules: [{ id: "hidden-alias", terms: [word], hint: "replace" }],
      }),
    );
    writeFile(root, "src/a.ts", `export const a = "${word}";\n`);

    const skipped = runCli(["--root", root, "--no-local-rules"]);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toContain("ok");

    const caught = runCli(["--root", root]);
    expect(caught.status).toBe(1);
    expect(caught.stderr).toContain("hygiene:local:hidden-alias: src/a.ts:1");
    expect(caught.stderr).not.toContain(word);

    const unknown = runCli(["--bogus"]);
    expect(unknown.status).toBe(1);
  });
});
