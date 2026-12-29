const REDACTED = "[REDACTED]";

// Match explicit credential names, including prefixed env names such as
// OPENAI_API_KEY, but not metadata such as token_type or token_count.
const CREDENTIAL_FIELDS = [
  "password", "passwd", "secret", "token", "api_key",
  "access_token", "refresh_token", "id_token", "client_secret",
  "bearer_token",
  "access_key", "secret_access_key", "session_token", "private_key",
];
const CREDENTIAL_NAME_PATTERN = String.raw`(?:[\w-]+[_-])?(?:${CREDENTIAL_FIELDS.map((name) => name.replaceAll("_", "[-_]?")).join("|")})`;
const CREDENTIAL_NAME = new RegExp(`^${CREDENTIAL_NAME_PATTERN}$`, "i");
const AUTHORIZATION_NAME = /^(?:proxy[-_]?)?authorization$/i;
const PRIVATE_KEY_ENVELOPE = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[ \t]*\r?\n(?:(?!-----BEGIN )[\s\S])*?\r?\n[ \t]*-----END \1-----/g;
// eslint-disable-next-line no-control-regex -- JSON string tokens exclude raw control characters.
const JSON_STRING = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.source;
const JSON_LEXEMES = new RegExp(`${JSON_STRING}|[{}\\[\\]]`, "g");
const QUOTED_VALUE = String.raw`(?:${JSON_STRING}|'(?:[^'\\\r\n]|\\.)*'|\x60[^\x60\r\n]*\x60)`;
// Authorization is also a diagnostic label. Require a supported scheme; use
// the same value boundary in plaintext, decoded JSON, and standalone Bearer.
const AUTH_SCHEME = String.raw`(?:basic|bearer|token|negotiate|ntlm)[ \t]+`;
const AUTH_CREDENTIAL = String.raw`(?:${QUOTED_VALUE}|\[REDACTED\]|[^\s"'\x60<>\\,;)}\]]+)`;
const AUTH_VALUE = new RegExp(String.raw`^([ \t]*${AUTH_SCHEME})${AUTH_CREDENTIAL}`, "i");
const TEXT_CARRIERS = [
  String.raw`\b((?:proxy-)?authorization:[ \t]*${AUTH_SCHEME}|Bearer[ \t]+)${AUTH_CREDENTIAL}`,
  String.raw`(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s:/?#@"<>\x60\\]*:[^\s/?#@"<>\x60\\]*@`,
  String.raw`(?<![\w-])(${CREDENTIAL_NAME_PATTERN}[ \t]*[:=][ \t]*(?:(?:Bearer|Basic)[ \t]+)?)(?:${QUOTED_VALUE}|\[REDACTED\]|[^\s,;"')\]}]+)`,
].join("|");
const TEXT_CREDENTIALS = new RegExp(TEXT_CARRIERS, "gi");
const HANDOFF_CARRIERS = new RegExp(`(${JSON_STRING})(\\s*:\\s*)(${JSON_STRING})|(${JSON_STRING})|${TEXT_CARRIERS}`, "gi");

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/folio_run_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bfolio_watch_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bdesk_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bfsh_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bwhs_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+/g, "[REDACTED]"],
  [/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]+/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]+/g, "[REDACTED]"],
];

function redactCarrierText(text: string): string {
  return text.replace(PRIVATE_KEY_ENVELOPE, REDACTED)
    .replace(TEXT_CREDENTIALS, (_match, authorization, url, field) => (
      `${authorization ?? url ?? field}${REDACTED}${url ? "@" : ""}`
    ));
}

type TextSpan = { start: number; end: number };

function literalSpans(text: string, secrets: string[]): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const secret of secrets) {
    for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1)) {
      spans.push({ start, end: start + secret.length });
    }
  }
  return spans;
}

function jsonContainers(text: string, candidates: TextSpan[]): TextSpan[] {
  const containers: TextSpan[] = [];
  for (const span of candidates.sort((a, b) => a.start - b.start)) {
    if (span.end <= (containers.at(-1)?.end ?? 0)) continue;
    try {
      JSON.parse(text.slice(span.start, span.end));
      containers.push(span);
    } catch {
      // Balanced brackets in prose are not necessarily JSON syntax.
    }
  }
  return containers;
}

function redactKnownHandoffSecrets(text: string, secrets: string[]): string {
  if (!secrets.length) return text;
  // Both scans use the original text. A JSON token cannot consume the prefix
  // of a raw match, and replacing one known value cannot split another match.
  const raw = literalSpans(text, secrets).sort((a, b) => a.start - b.start);
  if (!raw.length && !text.includes("\\")) return text;
  const spans: TextSpan[] = [];
  const open: Array<{ start: number; close: string }> = [];
  const candidates: TextSpan[] = [];
  const unescapedStrings: TextSpan[] = [];
  for (const match of text.matchAll(JSON_LEXEMES)) {
    const encoded = match[0];
    const start = match.index;
    const end = start + encoded.length;
    if (encoded[0] !== '"') {
      if (!raw.length) continue;
      if (encoded === "{" || encoded === "[") {
        open.push({ start, close: encoded === "{" ? "}" : "]" });
      } else {
        const opening = open.pop();
        if (opening?.close === encoded) candidates.push({ start: opening.start, end });
        else open.length = 0;
      }
      continue;
    }
    if (!encoded.includes("\\")) {
      if (raw.length) unescapedStrings.push({ start: start + 1, end: end - 1 });
      continue;
    }

    // Each JSON escape encodes exactly one UTF-16 code unit. Project decoded
    // matches back into the token so unrelated escapes and quotes stay intact.
    const decoded = literalSpans(JSON.parse(encoded) as string, secrets);
    if (!decoded.length) continue;
    const offsets: number[] = [];
    for (let i = 1; i < encoded.length - 1;) {
      offsets.push(start + i);
      i += encoded[i] === "\\" ? (encoded[i + 1] === "u" ? 6 : 2) : 1;
    }
    offsets.push(end - 1);
    for (const span of decoded) spans.push({ start: offsets[span.start]!, end: offsets[span.end]! });
  }

  // A raw match across JSON syntax (e.g. two array entries and their comma)
  // is not a value. Inside validated containers, only decoded strings count.
  // Unescaped string matches already have the correct raw offsets.
  let containerIndex = 0;
  let stringIndex = 0;
  const containers = jsonContainers(text, candidates);
  for (const span of raw) {
    while (containers[containerIndex] && containers[containerIndex]!.end <= span.start) containerIndex++;
    const container = containers[containerIndex];
    if (container && span.start > container.start && span.end < container.end) {
      while (unescapedStrings[stringIndex] && unescapedStrings[stringIndex]!.end <= span.start) stringIndex++;
      const string = unescapedStrings[stringIndex];
      if (!string || span.start < string.start || span.end > string.end) continue;
    }
    spans.push(span);
  }
  if (!spans.length) return text;

  let out = "";
  let end = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.start >= end) out += text.slice(end, span.start) + REDACTED;
    end = Math.max(end, span.end);
  }
  return out + text.slice(end);
}

function redactHandoff(text: string, secrets: string[]): string {
  const exact = redactKnownHandoffSecrets(text, secrets);

  // Match a whole JSON value or a plaintext carrier, not both. Scan decoded
  // string content for carriers too, without reserializing surrounding JSON.
  const out = exact.replace(PRIVATE_KEY_ENVELOPE, REDACTED).replace(
    HANDOFF_CARRIERS,
    (_match, key, separator, value, literal, authorization, url, field) => {
      if (!key && !literal) return `${authorization ?? url ?? field}${REDACTED}${url ? "@" : ""}`;
      const encoded = key ? value : literal;
      const decoded = JSON.parse(encoded) as string;
      const name = key ? JSON.parse(key) as string : "";
      const clean = CREDENTIAL_NAME.test(name) ? REDACTED : redactTokens(redactCarrierText(
        AUTHORIZATION_NAME.test(name) ? decoded.replace(AUTH_VALUE, `$1${REDACTED}`) : decoded,
      ));
      const result = clean === decoded ? encoded : JSON.stringify(clean);
      return key ? `${key}${separator}${result}` : result;
    },
  );
  return redactTokens(out);
}

function redactTokens(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function redactSensitiveText(
  text: string,
  knownSecrets?: Iterable<string | null | undefined>,
  purpose: "existing" | "model_handoff" = "existing",
): string {
  const secrets = [...(knownSecrets ?? [])]
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .sort((left, right) => right.length - left.length);
  if (purpose === "model_handoff") return redactHandoff(text, secrets);

  // Keep the legacy order and patterns, including in-place continuation.
  let out = text;
  for (const secret of secrets) out = out.split(secret).join(REDACTED);
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement);
  // Match :// before checking the scheme. The backward scheme scan cannot
  // cross another ://, so failed candidates do not rescan the same long run.
  return out
    .replace(/:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "://[REDACTED]@")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]");
}
