import { useEffect, useRef } from "react";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import { isActiveFleetAgent } from "@shared/fleet-tree";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type MessageKey } from "@/lib/messages";
import { dropEdge, reorderList, useListReorder } from "@/lib/reorder";

const connectionLabels: Record<ConnectionDto["connection"], MessageKey> = {
  idle: "hostNotConnected",
  connecting: "hostConnecting",
  connected: "hostConnected",
  disconnected: "hostDisconnected",
  disposed: "hostDisposed",
  error: "hostConnectionFailed",
};

type Direction = "up" | "down";

export function HostList({
  connections,
  selectedId,
  busy,
  onSelect,
  onReorder,
}: {
  connections: ConnectionDto[];
  selectedId: string;
  busy: boolean;
  onSelect: (id: string) => void;
  onReorder: (connectionIds: string[]) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const canReorder = connections.length > 1;
  const moveButtonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const pendingFocusRef = useRef<{ id: string; dir: Direction; expectedIndex: number } | null>(null);

  function setMoveRef(hostId: string, dir: Direction, node: HTMLButtonElement | null) {
    const key = `${hostId}:${dir}`;
    if (node) moveButtonRefs.current.set(key, node);
    else moveButtonRefs.current.delete(key);
  }

  function applyReorder(from: number, to: number, focus?: { id: string; dir: Direction }) {
    if (busy || !canReorder) return;
    const next = reorderList(connections, from, to);
    if (next === connections) return;
    if (focus) {
      pendingFocusRef.current = {
        id: focus.id,
        dir: focus.dir,
        expectedIndex: next.findIndex((item) => item.id === focus.id),
      };
    }
    onReorder(next.map((item) => item.id));
  }

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || busy) return;
    const currentIndex = connections.findIndex((item) => item.id === pending.id);
    if (currentIndex < 0) {
      pendingFocusRef.current = null;
      return;
    }
    if (currentIndex !== pending.expectedIndex) {
      pendingFocusRef.current = null;
      return;
    }
    pendingFocusRef.current = null;
    const active = document.activeElement;
    const focusDropped = !active || active === document.body || active === document.documentElement;
    const activeIsMoveButton = active instanceof HTMLButtonElement && [...moveButtonRefs.current.values()].includes(active);
    if (!focusDropped && !activeIsMoveButton) return;
    const preferred = moveButtonRefs.current.get(`${pending.id}:${pending.dir}`);
    if (preferred && !preferred.disabled) {
      preferred.focus();
      return;
    }
    const opposite: Direction = pending.dir === "up" ? "down" : "up";
    const fallback = moveButtonRefs.current.get(`${pending.id}:${opposite}`);
    if (fallback && !fallback.disabled) {
      fallback.focus();
    }
  }, [connections, busy]);

  const reorder = useListReorder<HTMLDivElement>((from, to) => applyReorder(from, to));
  const sourceIndex = reorder.sourceId == null ? null : connections.findIndex((item) => item.id === reorder.sourceId);

  function renderSelectButton(connection: ConnectionDto) {
    const active = connection.agents.filter(isActiveFleetAgent).length;
    const fresh = connection.freshness === "live" ? "live" : connection.connection === "error" ? "error" : "stale";
    return (
      <button
        key={canReorder ? undefined : connection.id}
        type="button"
        className={canReorder ? "row-link host-list-select" : "row-link"}
        data-active={connection.id === selectedId}
        onClick={() => onSelect(connection.id)}
      >
        <div className="chips">
          {connection.driverType === "webhook" ? null : <span className="status-dot" data-kind={fresh} aria-hidden="true" />}
          <strong>{connection.name}</strong>
          {connection.driverType === "webhook" ? <Badge tone="neutral">Webhook</Badge> : <>
            <span className="chip">{t(connection.transport === "relay" ? "relay" : "local")}</span>
            {connection.injectFolioMcp ? null : <span className="chip" data-kind="stale">{t("hostNotInjecting")}</span>}
            <span className="chip" data-kind={fresh}>
              {connection.retrying ? t("hostRetryAttempt", connection.retryAttempt) : t(connectionLabels[connection.connection])}
            </span>
          </>}
        </div>
        <div className="tiny">{display(connection.placeText ?? connection.place, language)}</div>
        {connection.driverType === "webhook" ? null : <div className="tiny">{t("hostSessionCounts", active, connection.agents.length)}</div>}
      </button>
    );
  }

  if (!canReorder) {
    return (
      <section className="panel">
        {connections.map((connection) => renderSelectButton(connection))}
      </section>
    );
  }

  return (
    <section className="panel host-list-panel">
      <p className="tiny host-order-hint">{t("hostOrderHint")}</p>
      <div ref={reorder.listRef} className="host-list">
        {connections.map((connection, index) => {
          const edge = dropEdge(index, connections.length, sourceIndex, reorder.target);
          const isSource = sourceIndex === index;
          const active = connection.id === selectedId;
          return (
            <div
              key={connection.id}
              className={`host-list-item${edge ? ` is-drop-${edge}` : ""}${isSource ? " is-reorder-source" : ""}`}
              data-reorder-id={connection.id}
              data-reorder-index={index}
              data-drop={edge ?? undefined}
              data-active={active || undefined}
            >
              <Button
                type="button"
                variant="ghost"
                className="reorder-handle"
                tabIndex={-1}
                disabled={busy}
                aria-label={t("hostDragOrder", connection.name)}
                onPointerDown={(event) => {
                  if (busy) return;
                  reorder.onHandlePointerDown(event);
                }}
              >
                <GripVertical aria-hidden="true" size={16} />
              </Button>
              {renderSelectButton(connection)}
              <div className="host-order-actions">
                <Button
                  ref={(node) => setMoveRef(connection.id, "up", node)}
                  type="button"
                  variant="ghost"
                  className="host-order-btn"
                  disabled={busy || index === 0}
                  aria-label={t("hostMoveUp", connection.name)}
                  title={t("hostMoveUp", connection.name)}
                  onClick={() => applyReorder(index, index - 1, { id: connection.id, dir: "up" })}
                >
                  <ArrowUp aria-hidden="true" size={14} />
                </Button>
                <Button
                  ref={(node) => setMoveRef(connection.id, "down", node)}
                  type="button"
                  variant="ghost"
                  className="host-order-btn"
                  disabled={busy || index === connections.length - 1}
                  aria-label={t("hostMoveDown", connection.name)}
                  title={t("hostMoveDown", connection.name)}
                  onClick={() => applyReorder(index, index + 2, { id: connection.id, dir: "down" })}
                >
                  <ArrowDown aria-hidden="true" size={14} />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
