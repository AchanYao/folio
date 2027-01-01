import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { faultKey, type ExtensionRegistry } from "./registry";
import type { ExtensionSlotId } from "./types";

const SLOW_RENDER_THRESHOLD_MS = 50;

type BoundaryProps = {
  registry: ExtensionRegistry;
  pluginId: string;
  itemId: string;
  slot: ExtensionSlotId;
  label?: string;
  compact?: boolean;
  retryNonce?: number;
  children: ReactNode;
};

type BoundaryState = {
  error: Error | null;
  localRetry: number;
};

function FaultFallback({
  label,
  itemId,
  slot,
  compact,
  onRetry,
}: {
  label?: string;
  itemId: string;
  slot: ExtensionSlotId;
  compact?: boolean;
  onRetry: () => void;
}) {
  const t = useTranslator();
  if (compact) {
    return (
      <button
        type="button"
        className="ext-horizon-pill ext-horizon-fault"
        data-slot-id={slot}
        title={t("extFaultCompactTitle", label || itemId)}
        onClick={onRetry}
      >
        <i className="dot danger" aria-hidden="true" />
        <span className="truncate">{t("extFaultCompactLabel")}</span>
      </button>
    );
  }
  return (
    <div className="ext-fault-card" role="alert" data-slot-id={slot}>
      <div className="ext-fault-copy">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{t("extFaultIsolated", label || itemId, slot)}</span>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        {t("extFaultRetry")}
      </Button>
    </div>
  );
}

export class ExtensionErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, localRetry: 0 };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error ?? "Extension error")) };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.registry.reportFault({
      pluginId: this.props.pluginId,
      itemId: this.props.itemId,
      slot: this.props.slot,
      error,
    });
  }

  componentDidUpdate(prevProps: BoundaryProps): void {
    if (prevProps.retryNonce !== this.props.retryNonce && this.state.error) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    const key = faultKey(this.props.slot, this.props.pluginId, this.props.itemId);
    this.props.registry.clearFault(key);
    this.setState((prev) => ({ error: null, localRetry: prev.localRetry + 1 }));
  };

  render(): ReactNode {
    if (this.state.error) {
      return (
        <FaultFallback
          label={this.props.label}
          itemId={this.props.itemId}
          slot={this.props.slot}
          compact={this.props.compact}
          onRetry={this.handleRetry}
        />
      );
    }
    return <span key={this.state.localRetry} className="ext-boundary-inner">{this.props.children}</span>;
  }
}

export function TimedExtensionRender({
  registry,
  pluginId,
  itemId,
  slot,
  render,
}: {
  registry: ExtensionRegistry;
  pluginId: string;
  itemId: string;
  slot: ExtensionSlotId;
  render: () => ReactNode;
}): ReactNode {
  const start = typeof performance !== "undefined" ? performance.now() : 0;
  const output = render();
  if (typeof performance !== "undefined") {
    const durationMs = performance.now() - start;
    if (durationMs > SLOW_RENDER_THRESHOLD_MS) {
      queueMicrotask(() => {
        registry.reportSlowRender({ pluginId, itemId, slot, durationMs });
      });
    }
  }
  return output;
}
