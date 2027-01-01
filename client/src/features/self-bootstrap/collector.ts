import type { Language } from "@/lib/messages";
import { translate } from "@/lib/messages";
import type { View } from "@/lib/page-route";

export const ALLOWED_DATA_ATTRS = [
  "data-slot-id",
  "data-testid",
  "data-canvas-id",
  "data-task-id",
  "data-stage-id",
  "data-stage-run-id",
  "data-host-id",
  "data-lane-id",
  "data-lane-kind",
  "data-card-id",
  "data-card-kind",
  "data-compare-slot",
  "data-status",
  "data-kind",
  "data-tone",
  "data-mode",
  "data-comment-section",
] as const;

const SENSITIVE_SELECTOR = [
  'input[type="password"]',
  "[data-sensitive]",
  "[data-bootstrap-ignore]",
  "[data-share-secret]",
  ".token-secret",
  ".token-secret-dialog",
  ".secret",
  '[autocomplete*="password"]',
  '[autocomplete="one-time-code"]',
].join(", ");

const SAFE_ROLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_CLASS_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/;
const SAFE_ATTR_VALUE_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const SENSITIVE_NAME_RE = /(?:password|passwd|secret|token|csrf|cookie|auth|credential)/i;
const MAX_PATH_DEPTH = 5;
const MAX_CLASSES = 4;

function stripControlAndBackticks(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || raw[i] === "`") continue;
    out += raw[i];
  }
  return out;
}

export type PageContextSnapshot = {
  pathname: string;
  view: View;
  style: string;
  theme: string;
  mode: string;
  language: Language;
  viewport: {
    width: number;
    height: number;
    dpr: number;
  };
};

export type PickedElementDescriptor = {
  tag: string;
  role: string | null;
  classes: string[];
  attrs: Record<string, string>;
  path: string;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
};

export function redactSecrets(raw: string): string {
  return raw
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/folio_run_[A-Za-z0-9_-]{4,}/g, "[REDACTED]")
    .replace(/desk_[A-Za-z0-9_-]{4,}/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]")
    .replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, "Basic [REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "[REDACTED]")
    .replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, "[REDACTED]")
    .replace(/(?:password|passwd|secret|csrf|cookie|token)\s*[:=]\s*[^\s,;]+/gi, "[REDACTED]");
}

export function sanitizePathname(rawPathname: string): string {
  const withoutQueryOrHash = rawPathname.split(/[?#]/, 1)[0] ?? "/";
  const cleaned = stripControlAndBackticks(withoutQueryOrHash)
    .replace(/\s+/g, "")
    .slice(0, 200) || "/";
  return redactSecrets(cleaned);
}

function parentAcrossShadow(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode?.();
  if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && root.host instanceof Element) {
    return root.host;
  }
  return null;
}

export function isSensitiveOrIgnoredElement(element: Element | null): boolean {
  if (!element) return true;
  let cursor: Element | null = element;
  while (cursor) {
    if (cursor.matches(SENSITIVE_SELECTOR)) return true;
    cursor = parentAcrossShadow(cursor);
  }
  return false;
}

function readSafeClasses(element: Element): string[] {
  const out: string[] = [];
  for (const name of Array.from(element.classList)) {
    if (out.length >= MAX_CLASSES) break;
    if (!SAFE_CLASS_RE.test(name)) continue;
    if (SENSITIVE_NAME_RE.test(name)) continue;
    if (redactSecrets(name) !== name) continue;
    out.push(name);
  }
  return out;
}

function readWhitelistedAttrs(element: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const attrName of ALLOWED_DATA_ATTRS) {
    const raw = element.getAttribute(attrName);
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) continue;
    if (!SAFE_ATTR_VALUE_RE.test(trimmed)) continue;
    if (redactSecrets(trimmed) !== trimmed) continue;
    attrs[attrName] = trimmed;
  }
  return attrs;
}

function formatStructuralSegment(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const classes = readSafeClasses(element);
  const classPart = classes[0] ? `.${classes[0]}` : "";
  const attrs = readWhitelistedAttrs(element);
  const firstAttrKey = Object.keys(attrs)[0];
  const attrPart = firstAttrKey ? `[${firstAttrKey}="${attrs[firstAttrKey]}"]` : "";
  return `${tag}${classPart}${attrPart}`;
}

export function describePickedElement(element: Element | null): PickedElementDescriptor | null {
  if (!element || isSensitiveOrIgnoredElement(element)) return null;
  const tag = element.tagName.toLowerCase();
  if (tag === "html" || tag === "body") return null;

  const rawRole = element.getAttribute("role")?.trim() ?? "";
  const role = rawRole && SAFE_ROLE_RE.test(rawRole) ? rawRole : null;
  const classes = readSafeClasses(element);
  const attrs = readWhitelistedAttrs(element);

  const segments: string[] = [];
  let cursor: Element | null = element;
  while (cursor && segments.length < MAX_PATH_DEPTH) {
    const curTag = cursor.tagName.toLowerCase();
    if (curTag === "body" || curTag === "html") break;
    if (isSensitiveOrIgnoredElement(cursor)) return null;
    segments.unshift(formatStructuralSegment(cursor));
    cursor = cursor.parentElement;
  }

  const box = typeof element.getBoundingClientRect === "function"
    ? element.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };

  return {
    tag,
    role,
    classes,
    attrs,
    path: segments.join(" > "),
    rect: {
      x: Math.round(box.left),
      y: Math.round(box.top),
      width: Math.round(box.width),
      height: Math.round(box.height),
    },
  };
}

export function collectPageContext(input: {
  view: View;
  style: string;
  theme: string;
  mode: string | null;
  language: Language;
}): PageContextSnapshot {
  const pathname = typeof window !== "undefined" ? sanitizePathname(window.location.pathname) : "/";
  const width = typeof window !== "undefined" ? Math.round(window.innerWidth) : 0;
  const height = typeof window !== "undefined" ? Math.round(window.innerHeight) : 0;
  const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
    ? Number(window.devicePixelRatio.toFixed(2))
    : 1;
  return {
    pathname,
    view: input.view,
    style: input.style,
    theme: input.theme,
    mode: input.mode ?? input.theme,
    language: input.language,
    viewport: { width, height, dpr },
  };
}

export function buildSelfBootstrapTitle(note: string, page: PageContextSnapshot, language: Language): string {
  const firstLine = note.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  const redacted = redactSecrets(firstLine);
  if (redacted.length > 0) {
    return redacted.length > 80 ? `${redacted.slice(0, 79)}…` : redacted;
  }
  return translate(language, "bootstrapDefaultTitle", page.pathname);
}

export function buildSelfBootstrapDescription(input: {
  note: string;
  page: PageContextSnapshot;
  target: PickedElementDescriptor | null;
  language: Language;
}): string {
  const { note, page, target, language } = input;
  const tr = (key: Parameters<typeof translate>[1], ...values: unknown[]) => translate(language, key, ...values);
  const lines: string[] = [
    note.trim(),
    "",
    `### ${tr("bootstrapDescSection")}`,
    `- ${tr("bootstrapDescPath")}: \`${page.pathname}\``,
    `- ${tr("bootstrapDescView")}: \`${page.view}\``,
    `- ${tr("bootstrapDescAppearance")}: \`${page.style}\` / \`${page.theme}\` (\`${page.mode}\`)`,
    `- ${tr("bootstrapDescLanguage")}: \`${page.language}\``,
    `- ${tr("bootstrapDescViewport")}: \`${page.viewport.width}x${page.viewport.height}\` @ \`${page.viewport.dpr}x\``,
  ];
  if (target) {
    lines.push(`- ${tr("bootstrapDescTargetPath")}: \`${target.path}\``);
    if (target.role) lines.push(`- ${tr("bootstrapDescTargetRole")}: \`${target.role}\``);
    const attrEntries = Object.entries(target.attrs);
    if (attrEntries.length > 0) {
      lines.push(`- ${tr("bootstrapDescTargetAttrs")}: ${attrEntries.map(([k, v]) => `\`${k}=${v}\``).join(", ")}`);
    }
    lines.push(`- ${tr("bootstrapDescTargetRect")}: \`${target.rect.x},${target.rect.y} (${target.rect.width}x${target.rect.height})\``);
  }
  return redactSecrets(lines.join("\n"));
}
