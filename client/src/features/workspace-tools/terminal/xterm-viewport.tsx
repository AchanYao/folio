import { useImperativeHandle, useEffect, useRef, forwardRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type {
  WorkspaceTerminalResizeIntent,
  WorkspaceTerminalSizeDto,
} from "@shared/dto/workspace-terminals";
import { applyStickyCtrl } from "./terminal-protocol";
import { resolveTerminalFontFamily, resolveTerminalTheme } from "./terminal-theme";

const RESIZE_THROTTLE_MS = 100;

export type XtermViewportHandle = {
  write: (data: Uint8Array) => void;
  reset: () => void;
  focus: () => void;
  getSize: () => WorkspaceTerminalSizeDto | undefined;
  fitAndClaim: () => void;
};

type XtermViewportProps = {
  terminalKey: string;
  ctrlArmedRef: React.RefObject<boolean>;
  onConsumeCtrl: () => void;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number, intent: WorkspaceTerminalResizeIntent) => void;
};

export const XtermViewport = forwardRef<XtermViewportHandle, XtermViewportProps>(function XtermViewport(
  { terminalKey, ctrlArmedRef, onConsumeCtrl, onInput, onResize },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastSizeRef = useRef<WorkspaceTerminalSizeDto | null>(null);

  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const onConsumeCtrlRef = useRef(onConsumeCtrl);
  onConsumeCtrlRef.current = onConsumeCtrl;

  const measureAndFit = (intent: WorkspaceTerminalResizeIntent, forceEmit: boolean) => {
    const host = hostRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!host || !term || !fit) return;
    if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    const cols = term.cols;
    const rows = term.rows;
    if (cols < 20 || rows < 5) return;
    const prev = lastSizeRef.current;
    const changed = !prev || prev.cols !== cols || prev.rows !== rows;
    if (changed || forceEmit) {
      lastSizeRef.current = { cols, rows };
      onResizeRef.current(cols, rows, intent);
    }
  };

  useImperativeHandle(ref, () => ({
    write(data) {
      termRef.current?.write(data);
    },
    reset() {
      termRef.current?.reset();
    },
    focus() {
      termRef.current?.focus();
    },
    getSize() {
      const term = termRef.current;
      if (!term || term.cols < 20 || term.rows < 5) return undefined;
      return { cols: term.cols, rows: term.rows };
    },
    fitAndClaim() {
      measureAndFit("claim", true);
    },
  }));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      allowProposedApi: false,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: resolveTerminalFontFamily(),
      theme: resolveTerminalTheme(),
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    lastSizeRef.current = null;

    if (host.clientWidth > 0 && host.clientHeight > 0) {
      try {
        fit.fit();
        if (term.cols >= 20 && term.rows >= 5) {
          lastSizeRef.current = { cols: term.cols, rows: term.rows };
        }
      } catch {
        /* ignore zero-size initial fit */
      }
    }

    const dataSub = term.onData((raw) => {
      if (ctrlArmedRef.current) {
        onConsumeCtrlRef.current();
        const transformed = applyStickyCtrl(raw);
        if (transformed !== null) {
          onInputRef.current(transformed);
          return;
        }
      }
      onInputRef.current(raw);
    });

    // Live theme & font sync on `data-theme` / `data-style` changes (INV-9).
    const themeObserver = new MutationObserver(() => {
      term.options.theme = resolveTerminalTheme();
      term.options.fontFamily = resolveTerminalFontFamily();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-style"],
    });

    // Throttled resize observer + visualViewport sync (100ms, skips 0x0).
    let resizeTimer: number | null = null;
    let lastRunAt = 0;
    const scheduleFit = () => {
      const now = Date.now();
      const remaining = RESIZE_THROTTLE_MS - (now - lastRunAt);
      if (remaining <= 0) {
        lastRunAt = now;
        measureAndFit("update", false);
        return;
      }
      if (resizeTimer !== null) return;
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        lastRunAt = Date.now();
        measureAndFit("update", false);
      }, remaining);
    };

    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleFit) : null;
    resizeObserver?.observe(host);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleFit);

    return () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      vv?.removeEventListener("resize", scheduleFit);
      themeObserver.disconnect();
      dataSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSizeRef.current = null;
    };
  }, [terminalKey, ctrlArmedRef]);

  return (
    <div
      ref={hostRef}
      className="ws-term-viewport"
      data-ws-terminal-viewport="true"
      onKeyDown={(event) => {
        // v1.1 #6: After xterm processes Esc on its helper textarea, stop bubbling so global window Esc listeners do not trigger.
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.stopPropagation();
        }
      }}
    />
  );
});
