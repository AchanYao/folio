import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Crosshair, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { useTranslator } from "@/lib/language";
import { message } from "@/lib/messages";
import { isComposingEvent } from "@/lib/shortcuts";
import {
  describePickedElement,
  isSensitiveOrIgnoredElement,
  type PickedElementDescriptor,
} from "./collector";

type HoverRect = { top: number; left: number; width: number; height: number; path: string };

export function ElementPicker({
  active,
  onPick,
  onCancel,
}: {
  active: boolean;
  onPick: (descriptor: PickedElementDescriptor) => void;
  onCancel: () => void;
}) {
  const t = useTranslator();
  const [hover, setHover] = useState<HoverRect | null>(null);

  useEffect(() => {
    if (!active) {
      setHover(null);
      return;
    }

    const resolveTarget = (clientX: number, clientY: number, fallback: EventTarget | null): Element | null => {
      if (typeof document.elementFromPoint === "function") {
        const hit = document.elementFromPoint(clientX, clientY);
        if (hit) return hit;
      }
      return fallback instanceof Element ? fallback : null;
    };

    const onMove = (event: PointerEvent | MouseEvent) => {
      const target = resolveTarget(event.clientX, event.clientY, event.target);
      const described = describePickedElement(target);
      if (!described || (described.rect.width <= 0 && described.rect.height <= 0)) {
        setHover(null);
        return;
      }
      setHover({
        top: described.rect.y,
        left: described.rect.x,
        width: described.rect.width,
        height: described.rect.height,
        path: described.path,
      });
    };

    const onPointerBlock = (event: PointerEvent | MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-bootstrap-picker-cancel]")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-bootstrap-picker-cancel]")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (target?.closest(".bootstrap-picker-capsule")) return;
      if (isSensitiveOrIgnoredElement(target)) {
        notify(message("bootstrapPickerSensitiveBlocked"));
        return;
      }
      const described = describePickedElement(target);
      if (!described) {
        notify(message("bootstrapPickerSensitiveBlocked"));
        return;
      }
      onPick(described);
    };

    // Capture-phase Escape strictly beats WorkspaceToolsOverlay, SheetFind, and lower layers.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposingEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onCancel();
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerdown", onPointerBlock, true);
    window.addEventListener("mousedown", onPointerBlock, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerdown", onPointerBlock, true);
      window.removeEventListener("mousedown", onPointerBlock, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [active, onPick, onCancel]);

  if (!active || typeof document === "undefined") return null;

  return createPortal(
    <>
      <div className="bootstrap-picker-capsule" role="status" data-bootstrap-ignore="true">
        <Crosshair size={14} aria-hidden="true" />
        <span>{hover ? hover.path : t("bootstrapPickerPrompt")}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-bootstrap-picker-cancel="true"
          onClick={onCancel}
        >
          <X size={13} aria-hidden="true" />
          <span>{t("cancel")}</span>
        </Button>
      </div>
      {hover ? (
        <div
          className="bootstrap-picker-highlight"
          data-bootstrap-ignore="true"
          aria-hidden="true"
          style={{
            top: `${hover.top}px`,
            left: `${hover.left}px`,
            width: `${hover.width}px`,
            height: `${hover.height}px`,
          }}
        />
      ) : null}
    </>,
    document.body,
  );
}
