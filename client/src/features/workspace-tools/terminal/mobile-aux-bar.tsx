import { useTranslator } from "@/lib/language";

type TerminalMobileAuxBarProps = {
  ctrlArmed: boolean;
  disabled: boolean;
  onToggleCtrl: () => void;
  onSendKey: (sequence: string) => void;
};

/**
 * Narrow-screen / touch 6-key auxiliary bar (AC-6, INV-9):
 * Esc, Tab, sticky Ctrl, Ctrl+C, Up, Down.
 * Uses `onPointerDown={preventDefault}` so mobile soft keyboard stays open; >= 44x44px hit targets.
 */
export function TerminalMobileAuxBar({
  ctrlArmed,
  disabled,
  onToggleCtrl,
  onSendKey,
}: TerminalMobileAuxBarProps) {
  const t = useTranslator();

  const keepFocus = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  return (
    <div className="ws-term-aux-bar" role="toolbar" aria-label={t("wsTerminalAuxBarLabel")}>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        onPointerDown={keepFocus}
        onClick={() => onSendKey("\x1b")}
      >
        Esc
      </button>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        onPointerDown={keepFocus}
        onClick={() => onSendKey("\t")}
      >
        Tab
      </button>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        aria-pressed={ctrlArmed}
        data-active={ctrlArmed ? "true" : undefined}
        onPointerDown={keepFocus}
        onClick={onToggleCtrl}
      >
        Ctrl
      </button>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        onPointerDown={keepFocus}
        onClick={() => onSendKey("\x03")}
      >
        Ctrl+C
      </button>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        aria-label={t("wsTerminalAuxUp")}
        onPointerDown={keepFocus}
        onClick={() => onSendKey("\x1b[A")}
      >
        ↑
      </button>
      <button
        type="button"
        className="ws-term-aux-key"
        disabled={disabled}
        aria-label={t("wsTerminalAuxDown")}
        onPointerDown={keepFocus}
        onClick={() => onSendKey("\x1b[B")}
      >
        ↓
      </button>
    </div>
  );
}
