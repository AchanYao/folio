export const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024;

export const HTML_PREVIEW_SANDBOX = "allow-scripts";

export const HTML_PREVIEW_ALLOW =
  "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; payment 'none'";

export const HTML_PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:;";

export type PreviewTheme = "light" | "dark";

export type HtmlDecodeResult =
  | { ok: true; html: string }
  | { ok: false; reason: "invalid_text" | "empty" };

export type ReadPreviewBytesResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "too_large"; sizeBytes: number };

const DANGEROUS_ELEMENTS_SELECTOR = "base, object, embed, applet, frame, frameset, portal";
const DANGEROUS_META_EQUIV = new Set(["refresh", "set-cookie"]);

const HSL_TRIPLET_RE = /^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%(?:\s*\/\s*\d+(?:\.\d+)?%?)?$/;
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch)\([0-9a-zA-Z.,%\s/+-]+\))$/;

const THEME_FALLBACKS: Record<PreviewTheme, Record<string, string>> = {
  light: {
    "--paseo-surface-0": "hsl(0 0% 100%)",
    "--paseo-surface-1": "hsl(220 14% 96%)",
    "--paseo-surface-2": "hsl(220 14% 96%)",
    "--paseo-border": "hsl(220 13% 88%)",
    "--paseo-foreground": "hsl(222 18% 11%)",
    "--paseo-foreground-muted": "hsl(220 8% 44%)",
    "--paseo-accent": "hsl(238 73% 61%)",
    "--paseo-accent-foreground": "hsl(0 0% 100%)",
    "--paseo-status-success": "hsl(152 45% 28%)",
    "--paseo-success-foreground": "hsl(0 0% 100%)",
    "--paseo-status-warning": "hsl(32 70% 32%)",
    "--paseo-warning-foreground": "hsl(0 0% 100%)",
    "--paseo-status-danger": "hsl(0 72% 42%)",
  },
  dark: {
    "--paseo-surface-0": "hsl(225 10% 10%)",
    "--paseo-surface-1": "hsl(225 10% 14%)",
    "--paseo-surface-2": "hsl(232 18% 21%)",
    "--paseo-border": "hsl(225 9% 19%)",
    "--paseo-foreground": "hsl(220 16% 90%)",
    "--paseo-foreground-muted": "hsl(220 11% 69%)",
    "--paseo-accent": "hsl(237 88% 79%)",
    "--paseo-accent-foreground": "hsl(237 37% 15%)",
    "--paseo-status-success": "hsl(152 40% 67%)",
    "--paseo-success-foreground": "hsl(152 35% 12%)",
    "--paseo-status-warning": "hsl(37 74% 69%)",
    "--paseo-warning-foreground": "hsl(36 40% 12%)",
    "--paseo-status-danger": "hsl(3 82% 73%)",
  },
};

const PASEO_TOKEN_SOURCES: ReadonlyArray<readonly [string, string]> = [
  ["--paseo-surface-0", "--background"],
  ["--paseo-surface-1", "--muted"],
  ["--paseo-surface-2", "--accent"],
  ["--paseo-border", "--border"],
  ["--paseo-foreground", "--foreground"],
  ["--paseo-foreground-muted", "--muted-foreground"],
  ["--paseo-accent", "--primary"],
  ["--paseo-accent-foreground", "--primary-foreground"],
  ["--paseo-status-success", "--success"],
  ["--paseo-status-warning", "--warning"],
  ["--paseo-status-danger", "--destructive"],
];

// UX guard only (not a security boundary): keeps placeholder links and #anchor
// links from triggering the host frame-src 'none' error page inside about:srcdoc.
const NAV_GUARD_SCRIPT = [
  'document.addEventListener("click",function(e){',
  "if(e.defaultPrevented)return;",
  'var t=e.target;if(!t||typeof t.closest!=="function")return;',
  'var a=t.closest("a[href]");if(!a)return;',
  'var raw=a.getAttribute("href");if(raw===null)return;',
  "var h=raw.trim();",
  'if(h.charAt(0)==="#"){',
  "e.preventDefault();",
  "var id=h.slice(1);",
  'if(!id){window.scrollTo({top:0,behavior:"smooth"});return;}',
  "try{id=decodeURIComponent(id);}catch(_){}",
  "var el=document.getElementById(id)||document.getElementsByName(id)[0];",
  'if(el&&typeof el.scrollIntoView==="function")el.scrollIntoView({behavior:"smooth"});',
  "return;}",
  "e.preventDefault();",
  "},false);",
].join("");

function sanitizeCssColor(raw: string, fallback: string): string {
  const value = raw.trim();
  if (!value) return fallback;
  if (HSL_TRIPLET_RE.test(value)) return `hsl(${value})`;
  if (SAFE_COLOR_RE.test(value)) return value;
  return fallback;
}

export function readThemeVariables(
  theme: PreviewTheme,
  computed?: Pick<CSSStyleDeclaration, "getPropertyValue"> | null,
): Record<string, string> {
  const fallbacks = THEME_FALLBACKS[theme];
  const styles = computed !== undefined
    ? computed
    : typeof window !== "undefined" &&
        typeof document !== "undefined" &&
        document.documentElement.dataset.theme === theme &&
        typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(document.documentElement)
      : null;

  const result: Record<string, string> = { ...fallbacks };
  if (!styles) return result;

  for (const [paseoName, folioToken] of PASEO_TOKEN_SOURCES) {
    result[paseoName] = sanitizeCssColor(styles.getPropertyValue(folioToken), fallbacks[paseoName]!);
  }
  return result;
}

export function decodeHtmlBytes(bytes: Uint8Array): HtmlDecodeResult {
  if (bytes.byteLength === 0) return { ok: false, reason: "empty" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "invalid_text" };
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.includes("\u0000")) return { ok: false, reason: "invalid_text" };
  if (text.trim().length === 0) return { ok: false, reason: "empty" };
  return { ok: true, html: text };
}

export async function readBoundedBytes(
  response: Response,
  controller: AbortController,
  maxBytes: number = MAX_HTML_PREVIEW_BYTES,
): Promise<ReadPreviewBytesResult> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && /^\d+$/.test(rawLength.trim())) {
    const contentLength = Number(rawLength.trim());
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      controller.abort();
      return { ok: false, reason: "too_large", sizeBytes: contentLength };
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          controller.abort();
          void reader.cancel().catch(() => {});
          return { ok: false, reason: "too_large", sizeBytes: total };
        }
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: merged };
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    return { ok: false, reason: "too_large", sizeBytes: buffer.byteLength };
  }
  return { ok: true, bytes: buffer };
}

function buildThemeCss(theme: PreviewTheme): string {
  const vars = readThemeVariables(theme);
  const declarations = Object.entries(vars)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
  return [
    ":root {",
    `  color-scheme: ${theme};`,
    declarations,
    "}",
    ":where(html, body) {",
    "  background-color: var(--paseo-surface-0);",
    "  color: var(--paseo-foreground);",
    "}",
  ].join("\n");
}

export function buildSandboxedHtml(rawHtml: string, theme: PreviewTheme): string {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");

  for (const el of doc.querySelectorAll(DANGEROUS_ELEMENTS_SELECTOR)) {
    el.remove();
  }
  for (const meta of doc.querySelectorAll("meta[http-equiv]")) {
    const equiv = meta.getAttribute("http-equiv")?.trim().toLowerCase() ?? "";
    if (DANGEROUS_META_EQUIV.has(equiv)) meta.remove();
  }

  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.body ?? null);
  }

  const charsetMeta = doc.createElement("meta");
  charsetMeta.setAttribute("charset", "utf-8");

  const cspMeta = doc.createElement("meta");
  cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
  cspMeta.setAttribute("content", HTML_PREVIEW_CSP);

  const themeStyle = doc.createElement("style");
  themeStyle.setAttribute("data-folio-preview-theme", "1");
  themeStyle.textContent = buildThemeCss(theme);

  const navScript = doc.createElement("script");
  navScript.setAttribute("data-folio-preview-nav", "1");
  navScript.textContent = NAV_GUARD_SCRIPT;

  head.prepend(charsetMeta, cspMeta, themeStyle, navScript);
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}
