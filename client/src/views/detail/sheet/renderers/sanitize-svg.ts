const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const FORBIDDEN_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "portal",
  "audio",
  "video",
  "animate",
  "animatetransform",
  "animatemotion",
  "discard",
  "handler",
  "listener",
  "set",
]);

const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "background"]);
const PAINT_URL_ATTRS = new Set([
  "marker-start",
  "marker-mid",
  "marker-end",
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
]);
const CSS_URL_RE = /url\s*\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const EXPRESSION_CSS_RE = /expression\s*\(|@import\b|-moz-binding\s*:/gi;

function normalizeAttrValue(raw: string): string {
  // Strip ASCII whitespace and control characters commonly used to obfuscate URL schemes.
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    out += raw[i];
  }
  return out;
}

function isFragmentOnlyUrl(raw: string): boolean {
  const compact = normalizeAttrValue(raw);
  return compact.length === 0 || compact.startsWith("#");
}

function isSafeAnchorUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  const compact = normalizeAttrValue(trimmed);
  if (compact.startsWith("#")) return true;
  if (!/^https?:\/\//i.test(compact)) return false;
  try {
    const parsed = new URL(compact);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeStyleText(css: string): string {
  const cleanedUrls = css.replace(CSS_URL_RE, (full, _quote: string, target: string) => (
    normalizeAttrValue(target).startsWith("#") ? full : "none"
  ));
  return cleanedUrls.replace(EXPRESSION_CSS_RE, "");
}

function bareLocalName(localName: string | null | undefined, qualifiedName: string): string {
  const raw = (localName || qualifiedName).toLowerCase();
  const colon = raw.lastIndexOf(":");
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function removeAttr(el: Element, attr: Attr): void {
  if (attr.namespaceURI) {
    el.removeAttributeNS(attr.namespaceURI, attr.localName);
  }
  el.removeAttribute(attr.name);
}

function hasExternalCssUrl(raw: string): boolean {
  let unsafe = false;
  raw.replace(CSS_URL_RE, (_full, _quote: string, target: string) => {
    if (!normalizeAttrValue(target).startsWith("#")) unsafe = true;
    return "";
  });
  return unsafe;
}

export function sanitizeSvg(rawSvg: string): string | null {
  if (!rawSvg || typeof rawSvg !== "string") return null;
  if (typeof DOMParser === "undefined") return null;

  const doc = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (!root || bareLocalName(root.localName, root.tagName) !== "svg") return null;

  const allElements = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const el of allElements) {
    if (!el.isConnected && el !== root) continue;
    const localTag = bareLocalName(el.localName, el.tagName);
    const ns = el.namespaceURI;
    // Strip forbidden tags (including namespace-prefixed variants like <svg:script>) and foreign XML namespaces.
    if (FORBIDDEN_SVG_TAGS.has(localTag) || (ns && ns !== SVG_NAMESPACE)) {
      el.remove();
      continue;
    }
    if (localTag === "style" && el.textContent) {
      el.textContent = sanitizeStyleText(el.textContent);
    }
    if (localTag === "a") {
      el.setAttribute("rel", "noreferrer noopener");
    }
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const localName = bareLocalName(attr.localName, attr.name);
      const rawName = attr.name.toLowerCase();
      if (localName.startsWith("on") || rawName.startsWith("on")) {
        removeAttr(el, attr);
        continue;
      }
      if (localName === "style") {
        const cleaned = sanitizeStyleText(attr.value);
        if (cleaned !== attr.value) el.setAttribute(attr.name, cleaned);
        continue;
      }
      if (URL_ATTRS.has(localName)) {
        // Only <a> may carry external http(s) links; <use>/<image>/<feImage> etc. allow #fragment only.
        const allowed = localTag === "a" ? isSafeAnchorUrl(attr.value) : isFragmentOnlyUrl(attr.value);
        if (!allowed) {
          removeAttr(el, attr);
          continue;
        }
      }
      if (PAINT_URL_ATTRS.has(localName) && hasExternalCssUrl(attr.value)) {
        removeAttr(el, attr);
      }
    }
  }

  return new XMLSerializer().serializeToString(root);
}
