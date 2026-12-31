import { useEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type RefObject } from "react";
import { useMinWidth } from "@/lib/use-min-width";

export const MOBILE_SHEET_MAX_WIDTH = 960;

export type MobileComposerForceSignals = {
  hasDraft: boolean;
  hasAttachments: boolean;
  hasRefs: boolean;
  hasFollowTarget: boolean;
  hasQueueItems: boolean;
  hasUnknownItems: boolean;
  hasError: boolean;
  hasTrayOpen: boolean;
  hasPopoverOpen: boolean;
  hasStagedSwitch: boolean;
  dragging: boolean;
};

export const EMPTY_MOBILE_COMPOSER_SIGNALS: MobileComposerForceSignals = {
  hasDraft: false,
  hasAttachments: false,
  hasRefs: false,
  hasFollowTarget: false,
  hasQueueItems: false,
  hasUnknownItems: false,
  hasError: false,
  hasTrayOpen: false,
  hasPopoverOpen: false,
  hasStagedSwitch: false,
  dragging: false,
};

const COMPOSER_OVERLAY_SELECTOR = [
  ".comment-composer-tray-portal",
  ".comment-stage-options",
  ".ws-ctrl-popover",
  ".ws-completion-popover",
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
].join(", ");

export function hasComposerExpandSignal(signals: MobileComposerForceSignals): boolean {
  return (
    signals.hasDraft
    || signals.hasAttachments
    || signals.hasRefs
    || signals.hasFollowTarget
    || signals.hasQueueItems
    || signals.hasUnknownItems
    || signals.hasError
    || signals.hasTrayOpen
    || signals.hasPopoverOpen
    || signals.hasStagedSwitch
    || signals.dragging
  );
}

export function shouldCollapseOnBlur(
  nextFocusTarget: EventTarget | null,
  form: HTMLElement | null,
  signals: MobileComposerForceSignals,
): boolean {
  if (hasComposerExpandSignal(signals)) return false;
  if (nextFocusTarget instanceof Node) {
    if (form?.contains(nextFocusTarget)) return false;
    if (nextFocusTarget instanceof Element && nextFocusTarget.closest(COMPOSER_OVERLAY_SELECTOR)) return false;
  }
  return true;
}

export function useMobileSheetComposer({
  enabled,
  focusTick = 0,
  signals,
  formRef,
  textareaRef,
}: {
  enabled: boolean;
  focusTick?: number;
  signals: MobileComposerForceSignals;
  formRef: RefObject<HTMLFormElement | null>;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const isDesktop = useMinWidth(MOBILE_SHEET_MAX_WIDTH + 1);
  const active = enabled && !isDesktop;
  const [userState, setUserState] = useState<"default" | "expanded" | "collapsed">("default");
  const hasSignal = hasComposerExpandSignal(signals);
  const urgentSignal =
    signals.dragging
    || signals.hasError
    || signals.hasUnknownItems
    || signals.hasFollowTarget
    || signals.hasTrayOpen
    || signals.hasPopoverOpen
    || signals.hasStagedSwitch;

  const prevFocusTickRef = useRef(focusTick);
  useEffect(() => {
    if (focusTick === prevFocusTickRef.current) return;
    prevFocusTickRef.current = focusTick;
    if (active && focusTick > 0) setUserState("expanded");
  }, [active, focusTick]);

  const prevUrgentRef = useRef(urgentSignal);
  useEffect(() => {
    const rose = urgentSignal && !prevUrgentRef.current;
    prevUrgentRef.current = urgentSignal;
    if (active && rose) setUserState("expanded");
  }, [active, urgentSignal]);

  useEffect(() => {
    if (!active) {
      setUserState("default");
      return;
    }
    if (userState === "collapsed" && !hasSignal) {
      setUserState("default");
    }
  }, [active, userState, hasSignal]);

  const expanded = !active || userState === "expanded" || (userState === "default" && hasSignal);
  const collapsed = active && !expanded;
  const hasHiddenDraft = collapsed && (signals.hasDraft || signals.hasAttachments || signals.hasRefs);

  function expand(focusInput = false) {
    if (!active) return;
    setUserState("expanded");
    if (focusInput) {
      const target = textareaRef?.current ?? formRef.current?.querySelector<HTMLTextAreaElement>("textarea") ?? null;
      if (target) {
        target.focus({ preventScroll: true });
        window.requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    }
  }

  function collapse() {
    if (!active) return;
    setUserState("collapsed");
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && formRef.current?.contains(activeEl)) {
      activeEl.blur();
    }
  }

  function onFocusCapture(event: ReactFocusEvent<HTMLFormElement>) {
    if (!active || expanded) return;
    if (event.target instanceof Element && event.target.closest('[data-no-composer-expand="true"]')) return;
    setUserState("expanded");
  }

  function onBlurCapture(event: ReactFocusEvent<HTMLFormElement>) {
    if (!active || !expanded) return;
    if (shouldCollapseOnBlur(event.relatedTarget, formRef.current, signals)) {
      setUserState("default");
    }
  }

  return {
    active,
    expanded,
    collapsed,
    hasHiddenDraft,
    expand,
    collapse,
    onFocusCapture,
    onBlurCapture,
  };
}
