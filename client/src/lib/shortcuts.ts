export const SINGLE_KEY_STORAGE_KEY = "folio.shortcuts-single-key";
export const CHORD_TIMEOUT_MS = 1000;

export type ShortcutPlatform = "apple" | "other";

export function detectPlatform(): ShortcutPlatform {
  if (typeof navigator === "undefined") return "other";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const candidate = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(candidate) ? "apple" : "other";
}

export function readSingleKeyEnabled(): boolean {
  try {
    return localStorage.getItem(SINGLE_KEY_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeSingleKeyEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SINGLE_KEY_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    /* Storage is optional; keep in-memory state usable. */
  }
}

export function isComposingEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function hasUnexpectedAltGraph(event: KeyboardEvent): boolean {
  return Boolean(event.getModifierState?.("AltGraph")) || (event.ctrlKey && event.altKey);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const role = target.getAttribute("role");
  if (role === "textbox" || role === "combobox" || role === "searchbox") return true;
  return Boolean(target.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"], [role="searchbox"]'));
}

export function hasModalDialog(): boolean {
  return typeof document !== "undefined" && Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

export function isShortcutsDialogTopModal(): boolean {
  if (typeof document === "undefined") return false;
  const modals = document.querySelectorAll('[role="dialog"], [aria-modal="true"]');
  const top = modals.item(modals.length - 1);
  return Boolean(top?.classList.contains("shortcuts-dialog"));
}

export function isSearchModShortcut(event: KeyboardEvent, platform: ShortcutPlatform): boolean {
  if (event.altKey || hasUnexpectedAltGraph(event)) return false;
  if (event.key.toLowerCase() !== "k") return false;
  return platform === "apple"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export function isSessionDrawerModShortcut(event: KeyboardEvent, platform: ShortcutPlatform): boolean {
  if (event.altKey || event.shiftKey || hasUnexpectedAltGraph(event)) return false;
  if (event.key.toLowerCase() !== "b") return false;
  return platform === "apple"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export function isSelfBootstrapModShortcut(event: KeyboardEvent, platform: ShortcutPlatform): boolean {
  if (event.altKey || event.shiftKey || hasUnexpectedAltGraph(event)) return false;
  if (event.key !== ".") return false;
  return platform === "apple"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export function isSubmitModShortcut(event: KeyboardEvent): boolean {
  return event.key === "Enter"
    && (event.ctrlKey || event.metaKey)
    && !event.altKey
    && !event.shiftKey
    && !hasUnexpectedAltGraph(event);
}

export function isPlainModifierFree(event: KeyboardEvent): boolean {
  return !event.metaKey && !event.ctrlKey && !event.altKey && !hasUnexpectedAltGraph(event);
}

export function searchAriaKeyShortcuts(platform: ShortcutPlatform): string {
  return platform === "apple" ? "Meta+k /" : "Control+k /";
}

export function submitAriaKeyShortcuts(platform: ShortcutPlatform): string {
  return platform === "apple" ? "Meta+Enter" : "Control+Enter";
}

export function sessionDrawerAriaKeyShortcuts(platform: ShortcutPlatform): string {
  return platform === "apple" ? "Meta+b" : "Control+b";
}

export function selfBootstrapAriaKeyShortcuts(platform: ShortcutPlatform): string {
  return platform === "apple" ? "Meta+." : "Control+.";
}
