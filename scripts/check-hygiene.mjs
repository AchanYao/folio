// Read-only public-repository hygiene gate. Exit 0 when scanned files satisfy
// built-in generic rules and any configured local private rules; exit 1 otherwise.
// Zero external dependencies; never echoes real usernames, secret terms, or raw patterns.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "..");

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "data",
  "coverage",
  ".codegraph",
  ".agents",
]);

const SKIP_REL_DIRS = new Set(["cli/dist"]);

const SKIP_FILE_NAMES = new Set([
  ".git",
  "CHANGELOG.md",
  "package-lock.json",
  "HANDOFF.md",
  ".folio-hygiene.local.json",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
  ".gz",
  ".tgz",
  ".tar",
  ".bz2",
  ".xz",
  ".7z",
  ".wasm",
  ".node",
  ".dylib",
  ".so",
  ".dll",
  ".exe",
  ".bin",
  ".mp3",
  ".mp4",
  ".mov",
  ".webm",
  ".wav",
  ".ogg",
  ".flac",
  ".psd",
  ".sqlite",
  ".db",
]);

const PLACEHOLDER_HOME_NAMES = new Set([
  "dev",
  "demo",
  "user",
  "users",
  "alice",
  "bob",
  "charlie",
  "me",
  "u",
  "name",
  "example",
  "test",
  "tester",
  "runner",
  "ci",
  "ubuntu",
  "node",
  "app",
  "agent",
  "folio",
  "workspace",
  "you",
  "yourname",
  "username",
  "placeholder",
  "someone",
  "admin",
  "guest",
  "local",
  "owner",
  "developer",
]);

const BUILTIN_RULE_DEFS = [
  {
    id: "hygiene:stage-code",
    patterns: [
      /\b(?:D-U\d+[a-z]?|B\d+[a-z]?\u2192B\d+[a-z]?)\b/,
      /\u9636\u6bb5\s*[A-Z](?:-[A-Z0-9]+)+/,
    ],
    hint: "\u66ff\u6362\u4e3a\u9762\u5411\u516c\u5f00\u4ed3\u5e93\u7684\u529f\u80fd\u8bed\u4e49\u63cf\u8ff0\uff08\u5982 \"unified composer\" / \"free sessions\" / \"\u9636\u6bb5 1\"\uff09",
  },
  {
    id: "hygiene:review-marker",
    patterns: [
      /\[(?:B|I|P|R)\d+(?:[/,\s-]+(?:B|I|P|R)?\d+)*\]/,
      /\u590d\u5ba1\s*[#\uff03]?\d+/,
    ],
    hint: "\u79fb\u9664\u5185\u90e8\u590d\u5ba1/\u7f3a\u9677\u7f16\u53f7\u6807\u8bb0\uff0c\u76f4\u63a5\u63cf\u8ff0\u88ab\u9a8c\u8bc1\u7684\u884c\u4e3a\u6216\u56de\u5f52\u573a\u666f",
  },
  {
    id: "hygiene:private-spec-ref",
    patterns: [
      new RegExp("\\b" + "WORKFLOW" + "-SPEC(?:\\.md|-archive\\.md)?\\b"),
      new RegExp("product" + "-design\\/(?:README\\.md|\\d{2}-[a-z0-9-]+\\.md|[A-Z0-9-]+\\.md)"),
      new RegExp("\\[\\s*\u5f85\u5b9e\u73b0\\s*\u00b7\\s*\u6743\u5a01\u57fa\u7ebf\\s*\\]"),
    ],
    hint: "\u79fb\u9664\u79c1\u6709\u89c4\u683c\u6587\u6863\u5f15\u7528\uff0c\u6216\u6539\u4e3a\u5f15\u7528\u516c\u5f00\u4ed3\u6587\u6863\uff08\u5982 docs/DESIGN.md\uff09",
  },
];

const HOME_PATH_UNIX_RE =
  /(?:^|[\s"'`(=:,{[])(?:file:\/\/(?:localhost)?)?\/(?:Users|home)\/([A-Za-z0-9._-]+)(?=\/|["'`\s,;)\]}]|$)/g;
const HOME_PATH_WIN_RE =
  /\b[A-Za-z]:\\{1,2}Users\\{1,2}([A-Za-z0-9._-]+)(?=\\|["'`\s,;)\]}]|$)/g;
const HOME_PATH_HINT =
  "\u66ff\u6362\u4e3a\u4e2d\u6027\u5360\u4f4d\u8def\u5f84\uff08\u5982 /Users/dev/... \u6216 C:\\\\Users\\\\demo\\\\...\uff09";

const IGNORE_DIRECTIVE_RE =
  /(?:\/\/|\/\*|#|<!--)\s*folio-hygiene-ignore(-next-line)?(?:\s*:\s*([^*\n]+?))?(?=\s*(?:\*\/|-->|$))/g;

const RULE_ID_TOKEN_RE = /^hygiene:[a-z0-9:_-]+$/i;
const LOCAL_RULE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const ALLOWED_FLAGS_RE = /^[iuv]*$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePosix(relPath) {
  return relPath.replace(/\\/g, "/");
}

function normalizeExcludePrefix(prefix) {
  const normalized = normalizePosix(prefix.trim()).replace(/^\.\//, "");
  return normalized.replace(/\/+$/, "");
}

function isExcludedByPrefix(relPath, excludePrefixes) {
  if (!excludePrefixes || excludePrefixes.length === 0) return false;
  for (const prefix of excludePrefixes) {
    if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function shouldSkipFile(fileName) {
  if (SKIP_FILE_NAMES.has(fileName)) return true;
  if (fileName === ".env") return true;
  if (fileName.startsWith(".env.") && fileName !== ".env.example") return true;
  if (fileName.endsWith(".sqlite") || fileName.includes(".sqlite-")) return true;
  if (fileName.endsWith(".log")) return true;
  const ext = path.extname(fileName).toLowerCase();
  if (ext && BINARY_EXTENSIONS.has(ext)) return true;
  return false;
}

function collectFiles(root) {
  const files = [];
  const stack = [""];

  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, relDir) : root;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        if (SKIP_REL_DIRS.has(relPath)) continue;
        stack.push(relPath);
      } else if (entry.isFile()) {
        if (shouldSkipFile(entry.name)) continue;
        files.push({ relPath, absPath: path.join(absDir, entry.name) });
      }
    }
  }

  return files;
}

function validateAndCompileLocalRules(raw, displayPath) {
  const errors = [];
  const compiled = [];

  if (!isPlainObject(raw)) {
    errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (root must be an object)`);
    return { rules: compiled, errors };
  }
  if (raw.version !== 1) {
    errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (version must be 1)`);
    return { rules: compiled, errors };
  }
  if (!Array.isArray(raw.rules)) {
    errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules must be an array)`);
    return { rules: compiled, errors };
  }

  for (let i = 0; i < raw.rules.length; i += 1) {
    const entry = raw.rules[i];
    if (!isPlainObject(entry)) {
      errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}] must be an object)`);
      continue;
    }
    if (typeof entry.id !== "string" || entry.id.length > 64 || !LOCAL_RULE_ID_RE.test(entry.id)) {
      errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].id is invalid)`);
      continue;
    }

    const hasTerms = entry.terms !== undefined;
    const hasPatterns = entry.patterns !== undefined;
    if (hasTerms && !Array.isArray(entry.terms)) {
      errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].terms must be an array)`);
      continue;
    }
    if (hasPatterns && !Array.isArray(entry.patterns)) {
      errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].patterns must be an array)`);
      continue;
    }

    const terms = hasTerms ? entry.terms : [];
    const patterns = hasPatterns ? entry.patterns : [];
    if (terms.length === 0 && patterns.length === 0) {
      errors.push(
        `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}] must define non-empty terms or patterns)`,
      );
      continue;
    }

    if (entry.caseSensitive !== undefined && typeof entry.caseSensitive !== "boolean") {
      errors.push(
        `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].caseSensitive must be boolean)`,
      );
      continue;
    }

    const flags = entry.flags === undefined ? "" : entry.flags;
    if (typeof flags !== "string" || !ALLOWED_FLAGS_RE.test(flags) || new Set(flags).size !== flags.length) {
      errors.push(
        `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].flags allows only unique i/u/v)`,
      );
      continue;
    }

    let hint = "\u66ff\u6362\u4e3a\u4e2d\u6027\u5360\u4f4d\u503c\uff08\u672c\u5730\u79c1\u6709\u89c4\u5219\u547d\u4e2d\uff09";
    if (entry.hint !== undefined) {
      if (typeof entry.hint !== "string") {
        errors.push(`check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].hint must be string)`);
        continue;
      }
      if (entry.hint.trim().length > 0) hint = entry.hint.trim();
    }

    const excludePrefixes = [];
    let excludeValid = true;
    if (entry.excludePaths !== undefined) {
      if (!Array.isArray(entry.excludePaths)) {
        errors.push(
          `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].excludePaths must be an array)`,
        );
        continue;
      }
      for (let j = 0; j < entry.excludePaths.length; j += 1) {
        const rawPrefix = entry.excludePaths[j];
        if (typeof rawPrefix !== "string" || normalizeExcludePrefix(rawPrefix).length === 0) {
          errors.push(
            `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].excludePaths[${j}] is invalid)`,
          );
          excludeValid = false;
          break;
        }
        excludePrefixes.push(normalizeExcludePrefix(rawPrefix));
      }
    }
    if (!excludeValid) continue;

    const regexes = [];
    let regexValid = true;

    const termFlags = entry.caseSensitive === true ? "" : "i";
    for (let j = 0; j < terms.length; j += 1) {
      const term = terms[j];
      if (typeof term !== "string" || term.length === 0) {
        errors.push(
          `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].terms[${j}] must be a non-empty string)`,
        );
        regexValid = false;
        break;
      }
      regexes.push(new RegExp(escapeRegExp(term), termFlags));
    }
    if (!regexValid) continue;

    for (let j = 0; j < patterns.length; j += 1) {
      const pat = patterns[j];
      if (typeof pat !== "string" || pat.length === 0) {
        errors.push(
          `check-hygiene: invalid local rules schema in ${displayPath} (rules[${i}].patterns[${j}] must be a non-empty string)`,
        );
        regexValid = false;
        break;
      }
      try {
        regexes.push(new RegExp(pat, flags));
      } catch {
        errors.push(
          `check-hygiene: invalid regex in ${displayPath} (rules[${i}].patterns[${j}])`,
        );
        regexValid = false;
        break;
      }
    }
    if (!regexValid) continue;

    compiled.push({
      id: `hygiene:local:${entry.id}`,
      patterns: regexes,
      hint,
      excludePrefixes,
    });
  }

  return { rules: compiled, errors };
}

function loadLocalRules(root, options) {
  const localRules = [];
  const errors = [];
  const seenRealPaths = new Set();

  const sources = [];
  const explicitPaths = Array.isArray(options.localRulePaths) ? options.localRulePaths : [];
  for (const p of explicitPaths) {
    sources.push({ filePath: path.resolve(p), explicit: true });
  }

  if (!options.disableDefaultLocalRules) {
    sources.push({ filePath: path.join(root, ".folio-hygiene.local.json"), explicit: false });
    const homeDir = options.homeDir ?? os.homedir();
    if (homeDir) {
      sources.push({
        filePath: path.join(homeDir, ".folio", "hygiene-private.json"),
        explicit: false,
      });
    }
  }

  for (const source of sources) {
    let realPath;
    try {
      realPath = fs.realpathSync(source.filePath);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : "";
      if (!source.explicit && code === "ENOENT") continue;
      errors.push(`check-hygiene: local rules file not readable: ${source.filePath}`);
      continue;
    }

    if (seenRealPaths.has(realPath)) continue;
    seenRealPaths.add(realPath);

    let text;
    try {
      text = fs.readFileSync(realPath, "utf8");
    } catch {
      errors.push(`check-hygiene: local rules file not readable: ${source.filePath}`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never echo err.message because JSON.parse errors may include raw secret snippets.
      errors.push(`check-hygiene: invalid JSON in local rules file: ${source.filePath}`);
      continue;
    }

    const compiled = validateAndCompileLocalRules(parsed, source.filePath);
    errors.push(...compiled.errors);
    localRules.push(...compiled.rules);
  }

  return { localRules, errors };
}

function parseIgnoreDirectives(line) {
  let current = null;
  let next = null;

  IGNORE_DIRECTIVE_RE.lastIndex = 0;
  for (const match of line.matchAll(IGNORE_DIRECTIVE_RE)) {
    const isNextLine = Boolean(match[1]);
    const rawRuleList = match[2];

    const record = () => {
      if (isNextLine) {
        if (!next) next = { all: false, ids: new Set() };
        return next;
      }
      if (!current) current = { all: false, ids: new Set() };
      return current;
    };

    const target = record();
    if (rawRuleList === undefined) {
      target.all = true;
    } else {
      const tokens = rawRuleList.trim().split(/[\s,]+/);
      for (const token of tokens) {
        if (token === "--") break;
        if (RULE_ID_TOKEN_RE.test(token)) {
          target.ids.add(token.toLowerCase());
        }
      }
    }
  }

  return { current, next };
}

function isRuleIgnored(ignoreSpec, ruleId) {
  if (!ignoreSpec) return false;
  if (ignoreSpec.all) return true;
  return ignoreSpec.ids.has(ruleId.toLowerCase());
}

function mergeIgnoreSpecs(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.all || b.all) return { all: true, ids: new Set() };
  const merged = new Set(a.ids);
  for (const id of b.ids) merged.add(id);
  return { all: false, ids: merged };
}

function hasDisallowedHomePath(line) {
  HOME_PATH_UNIX_RE.lastIndex = 0;
  for (const match of line.matchAll(HOME_PATH_UNIX_RE)) {
    const name = match[1];
    if (!name || name.startsWith(".")) continue;
    if (PLACEHOLDER_HOME_NAMES.has(name.toLowerCase())) continue;
    return true;
  }

  HOME_PATH_WIN_RE.lastIndex = 0;
  for (const match of line.matchAll(HOME_PATH_WIN_RE)) {
    const name = match[1];
    if (!name || name.startsWith(".")) continue;
    if (PLACEHOLDER_HOME_NAMES.has(name.toLowerCase())) continue;
    return true;
  }

  return false;
}

function scanFileContent(relPath, content, localRules) {
  const violations = [];
  const lines = content.split(/\r?\n/);
  let pendingNextLineIgnore = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNumber = i + 1;
    const directives = parseIgnoreDirectives(line);
    const activeIgnore = mergeIgnoreSpecs(pendingNextLineIgnore, directives.current);
    pendingNextLineIgnore = directives.next;

    for (const rule of BUILTIN_RULE_DEFS) {
      if (isRuleIgnored(activeIgnore, rule.id)) continue;
      if (rule.patterns.some((pat) => pat.test(line))) {
        violations.push({
          ruleId: rule.id,
          file: relPath,
          line: lineNumber,
          message: `${rule.id}: ${relPath}:${lineNumber} \u2014 ${rule.hint}`,
        });
      }
    }

    if (!isRuleIgnored(activeIgnore, "hygiene:home-path") && hasDisallowedHomePath(line)) {
      violations.push({
        ruleId: "hygiene:home-path",
        file: relPath,
        line: lineNumber,
        message: `hygiene:home-path: ${relPath}:${lineNumber} \u2014 ${HOME_PATH_HINT}`,
      });
    }

    for (const rule of localRules) {
      if (isExcludedByPrefix(relPath, rule.excludePrefixes)) continue;
      if (isRuleIgnored(activeIgnore, rule.id)) continue;
      if (rule.patterns.some((pat) => pat.test(line))) {
        violations.push({
          ruleId: rule.id,
          file: relPath,
          line: lineNumber,
          message: `${rule.id}: ${relPath}:${lineNumber} \u2014 ${rule.hint}`,
        });
      }
    }
  }

  return violations;
}

export function checkHygiene(root = defaultRoot, options = {}) {
  const resolvedRoot = path.resolve(root);
  const { localRules, errors } = loadLocalRules(resolvedRoot, options);
  const files = collectFiles(resolvedRoot);
  const violations = [];
  let filesScanned = 0;

  for (const file of files) {
    let buffer;
    try {
      buffer = fs.readFileSync(file.absPath);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue;
    filesScanned += 1;
    const content = buffer.toString("utf8");
    const relPath = normalizePosix(file.relPath);
    violations.push(...scanFileContent(relPath, content, localRules));
  }

  violations.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return {
    ok: errors.length === 0 && violations.length === 0,
    filesScanned,
    violations,
    errors,
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function main() {
  let root = defaultRoot;
  let disableDefaultLocalRules = false;
  const localRulePaths = [];
  const argv = process.argv.slice(2);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) fail("check-hygiene: --root requires a directory path");
      root = path.resolve(value);
      i += 1;
    } else if (arg === "--local-rules") {
      const value = argv[i + 1];
      if (!value) fail("check-hygiene: --local-rules requires a file path");
      localRulePaths.push(path.resolve(value));
      i += 1;
    } else if (arg === "--no-local-rules") {
      disableDefaultLocalRules = true;
    } else {
      fail(`check-hygiene: unknown argument ${arg}`);
    }
  }

  const envLocalRules = process.env.FOLIO_HYGIENE_LOCAL_RULES?.trim();
  if (envLocalRules) {
    localRulePaths.push(path.resolve(envLocalRules));
  }

  const result = checkHygiene(root, {
    localRulePaths,
    disableDefaultLocalRules,
  });

  if (!result.ok) {
    const lines = [...result.errors, ...result.violations.map((v) => v.message)];
    fail(lines.join("\n"));
  }

  process.stdout.write(`check-hygiene: ok (${result.filesScanned} files scanned)\n`);
}

if (isDirectRun()) main();
