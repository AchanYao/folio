import { useEffect, useId, useState } from "react";
import { Code2, GitBranch } from "lucide-react";
import { useTranslator } from "@/lib/language";
import { appearanceColor, type AppearanceStyle, type AppearanceTheme } from "@shared/appearance";
import { appearancePalette } from "@/lib/appearance-palette";
import { useDocumentAppearance } from "../sheet-appearance";
import { CodeBlock } from "./code-block";
import { sanitizeSvg } from "./sanitize-svg";

type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
};

let mermaidPromise: Promise<MermaidApi> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((mod) => (mod.default ?? mod) as unknown as MermaidApi);
  }
  return mermaidPromise;
}

const HSL_TRIPLET_RE = /^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%(?:\s*\/\s*\d+(?:\.\d+)?%?)?$/;

function readSemanticColor(token: string, style: AppearanceStyle, theme: AppearanceTheme): string {
  const fallback = appearanceColor(appearancePalette, style, theme, token);
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  if (!raw) return fallback;
  if (HSL_TRIPLET_RE.test(raw)) return `hsl(${raw})`;
  return raw;
}

export function buildMermaidThemeVariables(style: AppearanceStyle, theme: AppearanceTheme): Record<string, string | boolean> {
  const bg = readSemanticColor("--background", style, theme);
  const muted = readSemanticColor("--muted", style, theme);
  const accent = readSemanticColor("--accent", style, theme);
  const fg = readSemanticColor("--foreground", style, theme);
  const fgMuted = readSemanticColor("--muted-foreground", style, theme);
  const border = readSemanticColor("--border", style, theme);
  const primary = readSemanticColor("--primary", style, theme);
  const primaryFg = readSemanticColor("--primary-foreground", style, theme);

  return {
    darkMode: theme === "dark",
    background: bg,
    mainBkg: bg,
    secondBkg: muted,
    tertiaryColor: accent,
    primaryColor: accent,
    primaryTextColor: fg,
    primaryBorderColor: border,
    secondaryColor: muted,
    secondaryTextColor: fg,
    secondaryBorderColor: border,
    tertiaryTextColor: fg,
    tertiaryBorderColor: border,
    lineColor: fgMuted,
    textColor: fg,
    nodeBorder: border,
    clusterBkg: muted,
    clusterBorder: border,
    edgeLabelBackground: bg,
    actorBkg: bg,
    actorBorder: border,
    actorTextColor: fg,
    actorLineColor: fgMuted,
    signalColor: fg,
    signalTextColor: fg,
    labelBoxBkgColor: muted,
    labelBoxBorderColor: border,
    labelTextColor: fg,
    noteBkgColor: accent,
    noteTextColor: fg,
    noteBorderColor: primary,
    activationBkgColor: primary,
    activationBorderColor: primary,
    activeTaskBkgColor: primary,
    activeTaskBorderColor: primary,
    taskTextDarkColor: primaryFg,
  };
}

function cleanupMermaidArtifacts(renderId: string): void {
  if (typeof document === "undefined") return;
  const stale = document.getElementById(renderId);
  stale?.remove();
  const staleD = document.getElementById(`d${renderId}`);
  staleD?.remove();
}

async function renderMermaidDiagram(
  renderId: string,
  source: string,
  style: AppearanceStyle,
  theme: AppearanceTheme,
): Promise<{ svg: string | null; failed: boolean }> {
  const run = async () => {
    try {
      const mermaid = await loadMermaid();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: buildMermaidThemeVariables(style, theme),
      });
      const result = await mermaid.render(renderId, source);
      const cleaned = sanitizeSvg(result?.svg ?? "");
      if (!cleaned) return { svg: null, failed: true };
      return { svg: cleaned, failed: false };
    } catch {
      cleanupMermaidArtifacts(renderId);
      return { svg: null, failed: true };
    }
  };
  const task = renderQueue.then(run, run);
  renderQueue = task.then(() => undefined, () => undefined);
  return task;
}

export function MermaidBlock({ code }: { code: string }) {
  const t = useTranslator();
  const appearance = useDocumentAppearance();
  const rawId = useId();
  const renderId = `folio-mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [mode, setMode] = useState<"diagram" | "source">("diagram");
  const [state, setState] = useState<{ svg: string | null; failed: boolean; loading: boolean }>({
    svg: null,
    failed: false,
    loading: true,
  });

  useEffect(() => {
    if (mode !== "diagram") return;
    let cancelled = false;
    setState((current) => (current.svg ? { ...current, loading: true } : { svg: null, failed: false, loading: true }));
    void renderMermaidDiagram(renderId, code, appearance.style, appearance.theme).then((res) => {
      if (cancelled) return;
      setState({ svg: res.svg, failed: res.failed, loading: false });
    });
    return () => {
      cancelled = true;
      cleanupMermaidArtifacts(renderId);
    };
  }, [code, appearance.style, appearance.theme, renderId, mode]);

  const modeToggle = (
    <button
      type="button"
      className="sheet-code-action-btn"
      onClick={() => setMode((current) => (current === "diagram" ? "source" : "diagram"))}
      aria-pressed={mode === "source"}
    >
      {mode === "diagram" ? <Code2 size={13} aria-hidden="true" /> : <GitBranch size={13} aria-hidden="true" />}
      <span>{mode === "diagram" ? t("sheetMermaidViewSource") : t("sheetMermaidViewDiagram")}</span>
    </button>
  );

  if (mode === "source" || state.failed) {
    return (
      <div className="sheet-mermaid-fallback" data-mermaid-error={state.failed ? "true" : undefined}>
        {state.failed ? (
          <p className="tiny sheet-mermaid-error-note" role="status">{t("sheetMermaidRenderFailed")}</p>
        ) : null}
        <CodeBlock
          code={code}
          language="mermaid"
          headerExtra={state.failed ? undefined : modeToggle}
        />
      </div>
    );
  }

  return (
    <div className="sheet-mermaid-block" data-mermaid-state={state.loading ? "loading" : "ready"}>
      <div className="sheet-code-head">
        <span className="sheet-code-lang">mermaid</span>
        <div className="sheet-code-actions">{modeToggle}</div>
      </div>
      {state.svg ? (
        <div
          className="sheet-mermaid-canvas"
          dangerouslySetInnerHTML={{ __html: state.svg }}
        />
      ) : (
        <div className="sheet-mermaid-loading tiny">{t("sheetMermaidLoading")}</div>
      )}
    </div>
  );
}
