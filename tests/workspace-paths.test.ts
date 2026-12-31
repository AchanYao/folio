import { describe, expect, it } from "vitest";
import {
  detectTextLineEnding,
  isDefaultIgnoredWorkspaceEntry,
  isHiddenGitSegment,
  mapDiffPathToWorkspaceRelative,
  resolveFileLinkToWorkspacePath,
  serializeContentForLineEnding,
  validateWorkspaceRelativePath,
} from "../shared/workspace-paths.js";

describe("workspace path security & text fidelity (A4–A7)", () => {
  it("validates relative paths without trimming and enforces A7 tilde/.git rules", () => {
    expect(validateWorkspaceRelativePath("src/index.ts")).toEqual({ ok: true, path: "src/index.ts" });
    expect(validateWorkspaceRelativePath("./src/index.ts")).toEqual({ ok: true, path: "src/index.ts" });
    expect(validateWorkspaceRelativePath(".gitignore")).toEqual({ ok: true, path: ".gitignore" });
    expect(validateWorkspaceRelativePath(".github/workflows/ci.yml")).toEqual({ ok: true, path: ".github/workflows/ci.yml" });

    // A7: `file~` and `~user` are valid; `~` and `~/x` (including after `./` stripping) are rejected.
    expect(validateWorkspaceRelativePath("file~")).toEqual({ ok: true, path: "file~" });
    expect(validateWorkspaceRelativePath("./file~")).toEqual({ ok: true, path: "file~" });
    expect(validateWorkspaceRelativePath("~user")).toEqual({ ok: true, path: "~user" });
    expect(validateWorkspaceRelativePath("./~user")).toEqual({ ok: true, path: "~user" });
    expect(validateWorkspaceRelativePath("dir/~user/a.ts")).toEqual({ ok: true, path: "dir/~user/a.ts" });
    expect(validateWorkspaceRelativePath("~")).toEqual({ ok: false, reason: "home" });
    expect(validateWorkspaceRelativePath("~/secret.txt")).toEqual({ ok: false, reason: "home" });
    expect(validateWorkspaceRelativePath("./~")).toEqual({ ok: false, reason: "home" });
    expect(validateWorkspaceRelativePath("./~/secret")).toEqual({ ok: false, reason: "home" });
    expect(validateWorkspaceRelativePath("././~/secret.txt")).toEqual({ ok: false, reason: "home" });

    // A7: Do NOT trim leading/trailing whitespace on relative paths.
    expect(validateWorkspaceRelativePath(" leading.ts")).toEqual({ ok: true, path: " leading.ts" });
    expect(validateWorkspaceRelativePath("trailing.ts ")).toEqual({ ok: true, path: "trailing.ts " });

    // Root handling
    expect(validateWorkspaceRelativePath("", { allowRoot: true })).toEqual({ ok: true, path: "." });
    expect(validateWorkspaceRelativePath(".", { allowRoot: true })).toEqual({ ok: true, path: "." });
    expect(validateWorkspaceRelativePath("", { allowRoot: false })).toEqual({ ok: false, reason: "root_forbidden" });
    expect(validateWorkspaceRelativePath(".", { allowRoot: false })).toEqual({ ok: false, reason: "root_forbidden" });

    // Case-insensitive `.git` rejection
    expect(validateWorkspaceRelativePath(".git")).toEqual({ ok: false, reason: "git_dir" });
    expect(validateWorkspaceRelativePath(".git/config")).toEqual({ ok: false, reason: "git_dir" });
    expect(validateWorkspaceRelativePath(".GIT/config")).toEqual({ ok: false, reason: "git_dir" });
    expect(validateWorkspaceRelativePath("sub/.Git/HEAD")).toEqual({ ok: false, reason: "git_dir" });
    expect(isHiddenGitSegment(".GiT")).toBe(true);
    expect(isHiddenGitSegment(".gitignore")).toBe(false);

    // Traversal, absolute, Windows drive, UNC, URL scheme, backslash, control chars
    expect(validateWorkspaceRelativePath("../etc/passwd")).toEqual({ ok: false, reason: "traversal" });
    expect(validateWorkspaceRelativePath("a/../../b")).toEqual({ ok: false, reason: "traversal" });
    expect(validateWorkspaceRelativePath("/etc/hosts")).toEqual({ ok: false, reason: "absolute" });
    expect(validateWorkspaceRelativePath("//server/share/a.ts")).toEqual({ ok: false, reason: "absolute" });
    expect(validateWorkspaceRelativePath("C:\\Windows\\win.ini")).toEqual({ ok: false, reason: "backslash" });
    expect(validateWorkspaceRelativePath("C:/Windows/win.ini")).toEqual({ ok: false, reason: "drive" });
    expect(validateWorkspaceRelativePath("./C:/Windows/win.ini")).toEqual({ ok: false, reason: "drive" });
    expect(validateWorkspaceRelativePath("././C:/Windows/win.ini")).toEqual({ ok: false, reason: "drive" });
    expect(validateWorkspaceRelativePath("./D:file.txt")).toEqual({ ok: false, reason: "drive" });
    expect(validateWorkspaceRelativePath("././D:secret.txt")).toEqual({ ok: false, reason: "drive" });
    expect(validateWorkspaceRelativePath("a\\b.ts")).toEqual({ ok: false, reason: "backslash" });
    expect(validateWorkspaceRelativePath("file:///etc/hosts")).toEqual({ ok: false, reason: "scheme" });
    expect(validateWorkspaceRelativePath("a\0b.ts")).toEqual({ ok: false, reason: "control_char" });
    expect(validateWorkspaceRelativePath("a\nb.ts")).toEqual({ ok: false, reason: "control_char" });
    expect(validateWorkspaceRelativePath("a".repeat(1025))).toEqual({ ok: false, reason: "too_long" });
  });

  it("filters default ignored build directories without hiding files", () => {
    expect(isDefaultIgnoredWorkspaceEntry("node_modules", "directory")).toBe(true);
    expect(isDefaultIgnoredWorkspaceEntry("dist", "directory")).toBe(true);
    expect(isDefaultIgnoredWorkspaceEntry("dist", "file")).toBe(false);
    expect(isDefaultIgnoredWorkspaceEntry("src", "directory")).toBe(false);
  });

  it("maps diff paths across all four worktreeRelativeCwd states (A6)", () => {
    expect(mapDiffPathToWorkspaceRelative("src/app.ts", "")).toEqual({
      workspaceRelativePath: "src/app.ts",
      openable: true,
    });
    expect(mapDiffPathToWorkspaceRelative("packages/foo/src/index.ts", "packages/foo")).toEqual({
      workspaceRelativePath: "src/index.ts",
      openable: true,
    });
    expect(mapDiffPathToWorkspaceRelative("packages/foobar/src/index.ts", "packages/foo")).toEqual({
      workspaceRelativePath: null,
      openable: false,
    });
    expect(mapDiffPathToWorkspaceRelative("README.md", "packages/foo")).toEqual({
      workspaceRelativePath: null,
      openable: false,
    });
    expect(mapDiffPathToWorkspaceRelative("src/app.ts", null)).toEqual({
      workspaceRelativePath: null,
      openable: false,
    });
    expect(mapDiffPathToWorkspaceRelative("src/app.ts", undefined)).toEqual({
      workspaceRelativePath: null,
      openable: false,
    });
    expect(mapDiffPathToWorkspaceRelative(".git/HEAD", "")).toEqual({
      workspaceRelativePath: null,
      openable: false,
    });
  });

  it("resolves T1 assistant file links safely against rootPath with strict boundaries (A5)", () => {
    // POSIX exact case-sensitive match + `/` boundary
    expect(resolveFileLinkToWorkspacePath("/app/src/main.ts", "/app")).toEqual({
      ok: true,
      relativePath: "src/main.ts",
    });
    expect(resolveFileLinkToWorkspacePath("/app/src/my%20file.ts", "/app")).toEqual({
      ok: true,
      relativePath: "src/my file.ts",
    });
    expect(resolveFileLinkToWorkspacePath("/app-other/src/main.ts", "/app")).toEqual({
      ok: false,
      reason: "outside_workspace",
    });
    expect(resolveFileLinkToWorkspacePath("/App/src/main.ts", "/app")).toEqual({
      ok: false,
      reason: "outside_workspace",
    });
    expect(resolveFileLinkToWorkspacePath("/app/.GIT/config", "/app")).toEqual({
      ok: false,
      reason: "git_dir",
    });
    expect(resolveFileLinkToWorkspacePath("/app/src/main.ts", undefined)).toEqual({
      ok: false,
      reason: "no_root_path",
    });

    // Windows drive-letter case-insensitive match + `/` boundary
    expect(resolveFileLinkToWorkspacePath("c:\\Repo\\src\\a.ts", "C:\\Repo")).toEqual({
      ok: true,
      relativePath: "src/a.ts",
    });
    expect(resolveFileLinkToWorkspacePath("C:/Repo-Other/src/a.ts", "C:\\Repo")).toEqual({
      ok: false,
      reason: "outside_workspace",
    });

    // Relative links
    expect(resolveFileLinkToWorkspacePath("server/open.ts", null)).toEqual({
      ok: true,
      relativePath: "server/open.ts",
    });
    expect(resolveFileLinkToWorkspacePath("../outside.ts", null)).toEqual({
      ok: false,
      reason: "outside_workspace",
    });
    expect(resolveFileLinkToWorkspacePath(".git/HEAD", null)).toEqual({
      ok: false,
      reason: "git_dir",
    });
    expect(resolveFileLinkToWorkspacePath("./C:/Windows/win.ini", null)).toEqual({
      ok: false,
      reason: "outside_workspace",
    });
    expect(resolveFileLinkToWorkspacePath("./~/secret", null)).toEqual({
      ok: false,
      reason: "outside_workspace",
    });
  });

  it("classifies LF/CRLF/mixed line endings and preserves CRLF & BOM roundtrips (A4)", () => {
    expect(detectTextLineEnding("a\nb\n")).toBe("lf");
    expect(detectTextLineEnding("a\r\nb\r\n")).toBe("crlf");
    expect(detectTextLineEnding("a\r\nb\nc")).toBe("mixed");
    expect(detectTextLineEnding("a\rb")).toBe("mixed");

    // Simulating CodeMirror LF editing + pasting LF text into a CRLF file
    const pasted = "line1\npasted1\npasted2\nline2\n";
    expect(serializeContentForLineEnding(pasted, "crlf")).toBe("line1\r\npasted1\r\npasted2\r\nline2\r\n");

    // UTF-8 BOM preserved verbatim
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62]);
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bomBytes);
    expect(decoded.charCodeAt(0)).toBe(0xfeff);
    expect(detectTextLineEnding(decoded)).toBe("crlf");
    const docText = decoded.replace(/\r\n/g, "\n");
    const savedBytes = new TextEncoder().encode(serializeContentForLineEnding(docText, "crlf"));
    expect(Array.from(savedBytes)).toEqual(Array.from(bomBytes));
  });
});
