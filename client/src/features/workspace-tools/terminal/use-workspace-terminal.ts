import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_WORKSPACE_TERMINALS,
  WORKSPACE_TERMINAL_CLOSE_CODES,
  type WorkspaceTerminalItemDto,
  type WorkspaceTerminalResizeIntent,
  type WorkspaceTerminalSizeDto,
} from "@shared/dto/workspace-terminals";
import { errorText } from "@/lib/labels";
import { message, type DisplayText } from "@/lib/messages";
import {
  buildWorkspaceTerminalWsUrl,
  createWorkspaceTerminal,
  deleteWorkspaceTerminal,
  fetchWorkspaceTerminals,
  issueWorkspaceTerminalTicket,
} from "./api";
import {
  classifyTerminalCloseCode,
  parseTerminalServerFrame,
  splitInputIntoUtf8Chunks,
} from "./terminal-protocol";

export type TerminalConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "exited"
  | "error";

export type TerminalNotice = {
  tone: "warning" | "danger" | "neutral";
  text: DisplayText;
  canReconnect: boolean;
};

// Remember last selected terminal per `taskId:stageRunId` across tab switches (INV-9).
const lastSelectedByScope = new Map<string, string>();
const MAX_REMEMBERED_SCOPES = 64;

function rememberSelectedTerminal(scopeKey: string, terminalId: string | null): void {
  if (!terminalId) {
    lastSelectedByScope.delete(scopeKey);
    return;
  }
  if (lastSelectedByScope.has(scopeKey)) lastSelectedByScope.delete(scopeKey);
  else if (lastSelectedByScope.size >= MAX_REMEMBERED_SCOPES) {
    const oldest = lastSelectedByScope.keys().next().value;
    if (oldest !== undefined) lastSelectedByScope.delete(oldest);
  }
  lastSelectedByScope.set(scopeKey, terminalId);
}

export function resetRememberedTerminalSelectionForTest(): void {
  lastSelectedByScope.clear();
}

export type TerminalStreamCallbacks = {
  onReplayBegin: () => void;
  onReplayEnd: () => void;
  onData: (chunk: Uint8Array) => void;
};

export function useWorkspaceTerminal({
  taskId,
  stageRunId,
  refreshTick,
  getViewportSize,
  callbacksRef,
}: {
  taskId: string;
  stageRunId: string;
  refreshTick: number;
  getViewportSize: () => WorkspaceTerminalSizeDto | undefined;
  callbacksRef: React.RefObject<TerminalStreamCallbacks>;
}) {
  const scopeKey = `${taskId}:${stageRunId}`;

  const [loading, setLoading] = useState(true);
  const [supported, setSupported] = useState(true);
  const [maxTerminals, setMaxTerminals] = useState(MAX_WORKSPACE_TERMINALS);
  const [listError, setListError] = useState<DisplayText | null>(null);
  const [terminals, setTerminals] = useState<WorkspaceTerminalItemDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(() => lastSelectedByScope.get(scopeKey) ?? null);
  const [creating, setCreating] = useState(false);
  const [killingId, setKillingId] = useState<string | null>(null);
  const [pendingExternalKill, setPendingExternalKill] = useState<WorkspaceTerminalItemDto | null>(null);
  const [actionError, setActionError] = useState<DisplayText | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<TerminalConnectionStatus>("idle");
  const [notice, setNotice] = useState<TerminalNotice | null>(null);
  const [connectNonce, setConnectNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const listSeqRef = useRef(0);
  const getViewportSizeRef = useRef(getViewportSize);
  getViewportSizeRef.current = getViewportSize;

  const closeSocket = useCallback((code = WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL) => {
    const current = wsRef.current;
    wsRef.current = null;
    if (!current) return;
    current.onopen = null;
    current.onmessage = null;
    current.onerror = null;
    current.onclose = null;
    if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
      try {
        current.close(code);
      } catch {
        /* ignore close race */
      }
    }
  }, []);

  const loadList = useCallback(async (preferredId?: string | null) => {
    const seq = ++listSeqRef.current;
    setLoading(true);
    setListError(null);
    setActionError(null);
    try {
      const res = await fetchWorkspaceTerminals(taskId, { runId: stageRunId });
      if (seq !== listSeqRef.current) return;
      setMaxTerminals(res.maxTerminals);
      if (!res.supported) {
        setSupported(false);
        setTerminals([]);
        setSelectedId(null);
        rememberSelectedTerminal(scopeKey, null);
        return;
      }
      setSupported(true);
      setTerminals(res.terminals);
      setSelectedId((prev) => {
        const candidate = preferredId ?? prev ?? lastSelectedByScope.get(scopeKey) ?? null;
        if (candidate && res.terminals.some((item) => item.id === candidate)) {
          rememberSelectedTerminal(scopeKey, candidate);
          return candidate;
        }
        const first = res.terminals[0]?.id ?? null;
        rememberSelectedTerminal(scopeKey, first);
        return first;
      });
    } catch (err) {
      if (seq !== listSeqRef.current) return;
      setListError(errorText(err));
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [taskId, stageRunId, scopeKey]);

  // Initial & refresh load (no `t` or `language` in deps!).
  useEffect(() => {
    setPendingExternalKill(null);
    void loadList();
  }, [loadList, refreshTick]);

  // Connect single active WS for `selectedId` (INV-9: switching tabs closes old WS with 1000, never kills PTY).
  useEffect(() => {
    closeSocket(WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL);
    setNotice(null);

    if (!supported || !selectedId) {
      setConnectionStatus("idle");
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    setConnectionStatus("connecting");

    const openStream = async () => {
      try {
        const initialSize = getViewportSizeRef.current();
        const issued = await issueWorkspaceTerminalTicket(
          taskId,
          selectedId,
          {
            expectedRunId: stageRunId,
            ...(initialSize ? { cols: initialSize.cols, rows: initialSize.rows } : {}),
          },
          { signal: abortController.signal },
        );
        if (cancelled) return;

        const wsUrl = buildWorkspaceTerminalWsUrl(taskId, selectedId, issued.ticket);
        const ws = new WebSocket(wsUrl);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;

        let terminalExited = false;
        let receivedErrorFrame = false;

        ws.onmessage = (event) => {
          if (cancelled || wsRef.current !== ws) return;
          if (typeof event.data === "string") {
            const frame = parseTerminalServerFrame(event.data);
            if (!frame) return;
            if (frame.type === "ready") {
              setConnectionStatus("connected");
              setNotice(null);
              return;
            }
            if (frame.type === "replay_begin") {
              callbacksRef.current?.onReplayBegin();
              return;
            }
            if (frame.type === "replay_end") {
              setConnectionStatus("connected");
              callbacksRef.current?.onReplayEnd();
              return;
            }
            if (frame.type === "exit") {
              terminalExited = true;
              setConnectionStatus("exited");
              setNotice({
                tone: frame.reason === "error" ? "danger" : "neutral",
                text: frame.reason === "error"
                  ? (frame.message || message("wsTerminalStreamExitedError"))
                  : message("wsTerminalStreamExited"),
                canReconnect: frame.reason === "error",
              });
              return;
            }
            if (frame.type === "error") {
              receivedErrorFrame = true;
              setConnectionStatus("error");
              setNotice({
                tone: "danger",
                text: frame.code === "terminal_busy"
                  ? message("wsTerminalBusyBanner")
                  : (frame.message || message("wsTerminalDisconnectedBanner")),
                canReconnect: frame.code !== "terminal_not_found",
              });
            }
            return;
          }

          // Binary PTY data (v1.1 #4: deliver immediately without gating on `ready`).
          if (event.data instanceof ArrayBuffer) {
            callbacksRef.current?.onData(new Uint8Array(event.data));
          } else if (ArrayBuffer.isView(event.data)) {
            callbacksRef.current?.onData(
              new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength),
            );
          } else if (typeof Blob !== "undefined" && event.data instanceof Blob) {
            void event.data.arrayBuffer().then((buf) => {
              if (!cancelled && wsRef.current === ws) {
                callbacksRef.current?.onData(new Uint8Array(buf));
              }
            });
          }
        };

        ws.onerror = () => {
          if (cancelled || wsRef.current !== ws) return;
          if (!terminalExited && !receivedErrorFrame) {
            setConnectionStatus("disconnected");
          }
        };

        ws.onclose = (event) => {
          if (cancelled || wsRef.current !== ws) return;
          wsRef.current = null;
          if (terminalExited || receivedErrorFrame) return;
          const kind = classifyTerminalCloseCode(event.code);
          if (kind === "normal") {
            setConnectionStatus("idle");
            return;
          }
          if (kind === "exited") {
            setConnectionStatus("exited");
            setNotice({
              tone: "neutral",
              text: message("wsTerminalStreamExited"),
              canReconnect: false,
            });
            return;
          }
          setConnectionStatus("disconnected");
          if (kind === "backpressure") {
            setNotice({
              tone: "warning",
              text: message("wsTerminalBackpressureBanner"),
              canReconnect: true,
            });
          } else if (kind === "unauthorized") {
            setNotice({
              tone: "danger",
              text: message("wsTerminalSessionExpiredBanner"),
              canReconnect: false,
            });
          } else if (kind === "not_found") {
            setNotice({
              tone: "neutral",
              text: message("wsTerminalNotFoundBanner"),
              canReconnect: false,
            });
          } else if (kind === "conflict") {
            setNotice({
              tone: "warning",
              text: message("wsTerminalConflictBanner"),
              canReconnect: true,
            });
          } else {
            setNotice({
              tone: "warning",
              text: message("wsTerminalDisconnectedBanner"),
              canReconnect: true,
            });
          }
        };
      } catch (err) {
        if (cancelled || abortController.signal.aborted) return;
        setConnectionStatus("error");
        setNotice({
          tone: "danger",
          text: errorText(err),
          canReconnect: true,
        });
      }
    };

    void openStream();

    return () => {
      cancelled = true;
      abortController.abort();
      closeSocket(WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL);
    };
  }, [taskId, stageRunId, supported, selectedId, connectNonce, closeSocket, callbacksRef]);

  const selectTerminal = useCallback((terminalId: string) => {
    setPendingExternalKill(null);
    setActionError(null);
    setSelectedId(terminalId);
    rememberSelectedTerminal(scopeKey, terminalId);
  }, [scopeKey]);

  const createTerminal = useCallback(async () => {
    if (creating || !supported || terminals.length >= maxTerminals) return;
    setCreating(true);
    setActionError(null);
    setPendingExternalKill(null);
    try {
      const size = getViewportSizeRef.current();
      const res = await createWorkspaceTerminal(taskId, {
        expectedRunId: stageRunId,
        ...(size ? { cols: size.cols, rows: size.rows } : {}),
      });
      setTerminals((prev) => [...prev.filter((item) => item.id !== res.terminal.id), res.terminal]);
      setSelectedId(res.terminal.id);
      rememberSelectedTerminal(scopeKey, res.terminal.id);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setCreating(false);
    }
  }, [creating, supported, terminals.length, maxTerminals, taskId, stageRunId, scopeKey]);

  const performKill = useCallback(async (terminal: WorkspaceTerminalItemDto) => {
    if (killingId) return;
    setKillingId(terminal.id);
    setActionError(null);
    setPendingExternalKill(null);
    if (selectedId === terminal.id) {
      closeSocket(WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL);
    }
    try {
      await deleteWorkspaceTerminal(taskId, terminal.id, { expectedRunId: stageRunId });
      setTerminals((prev) => {
        const remaining = prev.filter((item) => item.id !== terminal.id);
        setSelectedId((curr) => {
          if (curr !== terminal.id) return curr;
          const nextId = remaining[0]?.id ?? null;
          rememberSelectedTerminal(scopeKey, nextId);
          return nextId;
        });
        return remaining;
      });
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setKillingId(null);
    }
  }, [killingId, selectedId, closeSocket, taskId, stageRunId, scopeKey]);

  const requestCloseTerminal = useCallback((terminal: WorkspaceTerminalItemDto) => {
    setActionError(null);
    if (terminal.origin === "external") {
      setPendingExternalKill(terminal);
      return;
    }
    void performKill(terminal);
  }, [performKill]);

  const confirmExternalKill = useCallback(() => {
    if (!pendingExternalKill) return;
    void performKill(pendingExternalKill);
  }, [pendingExternalKill, performKill]);

  const cancelExternalKill = useCallback(() => {
    setPendingExternalKill(null);
  }, []);

  const reconnect = useCallback(() => {
    if (!selectedId) {
      void loadList();
      return;
    }
    setActionError(null);
    setNotice(null);
    setConnectNonce((n) => n + 1);
  }, [selectedId, loadList]);

  const sendInput = useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const split = splitInputIntoUtf8Chunks(data);
    if (!split.ok) {
      setActionError(message("wsTerminalPasteTooLarge"));
      return;
    }
    for (const chunk of split.chunks) {
      if (ws.readyState !== WebSocket.OPEN) break;
      ws.send(JSON.stringify({ type: "input", data: chunk }));
    }
  }, []);

  const sendResize = useCallback((cols: number, rows: number, intent: WorkspaceTerminalResizeIntent = "update") => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const safeCols = Math.min(500, Math.max(20, Math.floor(cols)));
    const safeRows = Math.min(200, Math.max(5, Math.floor(rows)));
    ws.send(JSON.stringify({ type: "resize", cols: safeCols, rows: safeRows, intent }));
  }, []);

  return {
    loading,
    supported,
    maxTerminals,
    listError,
    terminals,
    selectedId,
    creating,
    killingId,
    pendingExternalKill,
    actionError,
    connectionStatus,
    notice,
    loadList,
    selectTerminal,
    createTerminal,
    requestCloseTerminal,
    confirmExternalKill,
    cancelExternalKill,
    reconnect,
    sendInput,
    sendResize,
  };
}
