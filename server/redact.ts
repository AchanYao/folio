const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+\S+/gi, "Bearer [REDACTED]"],
  [/folio_run_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bdesk_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+/g, "[REDACTED]"],
  [/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]+/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]+/g, "[REDACTED]"],
  [/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]"],
];

export function redactSensitiveText(text: string, knownSecrets?: Iterable<string | null | undefined>): string {
  const secrets = [...(knownSecrets ?? [])]
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .sort((left, right) => right.length - left.length);
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
