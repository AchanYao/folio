import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy, Eye } from "lucide-react";
import { useTranslator } from "@/lib/language";

type HljsCore = {
  getLanguage: (name: string) => unknown;
  registerLanguage: (name: string, language: unknown) => void;
  highlight: (code: string, options: { language: string; ignoreIllegals?: boolean }) => { value: string };
};

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  py: "python",
  python: "python",
  json: "json",
  jsonc: "json",
  sh: "bash",
  zsh: "bash",
  bash: "bash",
  shell: "shell",
  console: "shell",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  css: "css",
  scss: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  text: "plaintext",
  txt: "plaintext",
  plain: "plaintext",
  plaintext: "plaintext",
};

const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: unknown }>> = {
  typescript: () => import("highlight.js/lib/languages/typescript"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  python: () => import("highlight.js/lib/languages/python"),
  json: () => import("highlight.js/lib/languages/json"),
  bash: () => import("highlight.js/lib/languages/bash"),
  shell: () => import("highlight.js/lib/languages/shell"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  sql: () => import("highlight.js/lib/languages/sql"),
  css: () => import("highlight.js/lib/languages/css"),
  xml: () => import("highlight.js/lib/languages/xml"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  diff: () => import("highlight.js/lib/languages/diff"),
  go: () => import("highlight.js/lib/languages/go"),
  rust: () => import("highlight.js/lib/languages/rust"),
  java: () => import("highlight.js/lib/languages/java"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
};

let hljsPromise: Promise<HljsCore> | null = null;
const loadedLanguages = new Map<string, Promise<boolean>>();

function loadHljs(): Promise<HljsCore> {
  if (!hljsPromise) {
    hljsPromise = import("highlight.js/lib/core").then((mod) => (mod.default ?? mod) as unknown as HljsCore);
  }
  return hljsPromise;
}

export function resolveCodeLanguage(rawLang: string | undefined): string | null {
  if (!rawLang) return null;
  const cleaned = rawLang.trim().toLowerCase().replace(/^language-/, "");
  if (!cleaned) return null;
  return LANGUAGE_ALIASES[cleaned] ?? null;
}

export function stripTrailingBlankLines(code: string): string {
  return code.replace(/(?:\r?\n[ \t]*)+$/, "");
}

export async function highlightCodeText(code: string, rawLang: string | undefined): Promise<string | null> {
  const canonical = resolveCodeLanguage(rawLang);
  if (!canonical || canonical === "plaintext") return null;
  const loader = LANGUAGE_LOADERS[canonical];
  if (!loader) return null;
  const hljs = await loadHljs();
  if (!hljs.getLanguage(canonical)) {
    let pending = loadedLanguages.get(canonical);
    if (!pending) {
      pending = loader()
        .then((mod) => {
          hljs.registerLanguage(canonical, mod.default ?? mod);
          return true;
        })
        .catch(() => false);
      loadedLanguages.set(canonical, pending);
    }
    const ok = await pending;
    if (!ok) return null;
  }
  try {
    return hljs.highlight(code, { language: canonical, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

export async function copyPlainText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* Fallback to textarea copy below. */
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export function CodeBlock({
  code,
  language,
  onPreviewHtml,
  headerExtra,
}: {
  code: string;
  language?: string;
  onPreviewHtml?: () => void;
  headerExtra?: ReactNode;
}) {
  const t = useTranslator();
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const normalized = stripTrailingBlankLines(code);
  const displayLang = (language ?? "").trim().replace(/^language-/, "") || "text";
  const canonical = resolveCodeLanguage(language);

  useEffect(() => {
    if (!canonical || canonical === "plaintext" || !normalized) {
      setHighlightedHtml(null);
      return;
    }
    let cancelled = false;
    void highlightCodeText(normalized, canonical).then((html) => {
      if (!cancelled) setHighlightedHtml(html);
    });
    return () => { cancelled = true; };
  }, [normalized, canonical]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    void copyPlainText(normalized).then((ok) => {
      if (ok) setCopied(true);
    });
  };

  return (
    <div className="sheet-code-block" data-language={displayLang.toLowerCase()}>
      <div className="sheet-code-head">
        <span className="sheet-code-lang">{displayLang}</span>
        <div className="sheet-code-actions">
          {headerExtra}
          {onPreviewHtml ? (
            <button
              type="button"
              className="sheet-code-action-btn"
              onClick={onPreviewHtml}
              aria-label={t("sheetHtmlPreviewAction")}
            >
              <Eye size={13} aria-hidden="true" />
              <span>{t("sheetHtmlPreviewAction")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="sheet-code-action-btn"
            onClick={handleCopy}
            aria-label={copied ? t("sheetCodeCopied") : t("sheetCodeCopy")}
            aria-live="polite"
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? t("sheetCodeCopied") : t("sheetCodeCopy")}</span>
          </button>
        </div>
      </div>
      <pre className="sheet-code-pre">
        {highlightedHtml ? (
          <code
            className={`hljs language-${canonical ?? "plaintext"}`}
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code className={canonical ? `language-${canonical}` : undefined}>{normalized}</code>
        )}
      </pre>
    </div>
  );
}
