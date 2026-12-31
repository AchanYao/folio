import type { Extension } from "@codemirror/state";

function extensionOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) return base.slice(dot + 1);
  return base;
}

export function languageLabelForPath(filePath: string): string {
  const ext = extensionOf(filePath);
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "TypeScript";
    case "tsx":
      return "TSX";
    case "js":
    case "mjs":
    case "cjs":
      return "JavaScript";
    case "jsx":
      return "JSX";
    case "json":
    case "jsonc":
      return "JSON";
    case "css":
    case "scss":
    case "less":
      return "CSS";
    case "html":
    case "htm":
    case "svg":
    case "xml":
      return "HTML";
    case "md":
    case "mdx":
      return "Markdown";
    case "py":
      return "Python";
    case "rs":
      return "Rust";
    case "yml":
    case "yaml":
      return "YAML";
    case "sql":
      return "SQL";
    default:
      return "Plain Text";
  }
}

/**
 * Dynamically imports only the matching CodeMirror 6 language extension on demand
 * so initial app bundles stay free of language grammars (INV-6).
 */
export async function loadCodeMirrorLanguage(filePath: string): Promise<Extension | null> {
  const ext = extensionOf(filePath);
  switch (ext) {
    case "ts":
    case "mts":
    case "cts": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: true });
    }
    case "js":
    case "mjs":
    case "cjs": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript();
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true });
    }
    case "json":
    case "jsonc": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "css":
    case "scss":
    case "less": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "html":
    case "htm":
    case "svg":
    case "xml": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "md":
    case "mdx": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "py": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "rs": {
      const { rust } = await import("@codemirror/lang-rust");
      return rust();
    }
    case "yml":
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return yaml();
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
    default:
      return null;
  }
}
