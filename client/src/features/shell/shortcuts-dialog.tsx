import { useId, useRef, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useTranslator } from "@/lib/language";
import type { ShortcutPlatform } from "@/lib/shortcuts";

function KeyCap({ children, dim = false }: { children: ReactNode; dim?: boolean }) {
  return <kbd className="shortcut-kbd" data-dim={dim ? "true" : undefined}>{children}</kbd>;
}

function ShortcutRow({
  label,
  keys,
  dim = false,
}: {
  label: string;
  keys: ReactNode;
  dim?: boolean;
}) {
  return (
    <div className="shortcuts-row" data-disabled={dim ? "true" : undefined}>
      <span className="shortcuts-label">{label}</span>
      <span className="shortcuts-keys">{keys}</span>
    </div>
  );
}

export function ShortcutsDialog({
  open,
  onOpenChange,
  platform,
  singleKeyEnabled,
  onSingleKeyChange,
  onRestoreFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platform: ShortcutPlatform;
  singleKeyEnabled: boolean;
  onSingleKeyChange: (enabled: boolean) => void;
  onRestoreFocus?: () => HTMLElement | null;
}) {
  const t = useTranslator();
  const toggleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const apple = platform === "apple";
  const singleOff = !singleKeyEnabled;

  const modSearchKeys = apple ? (
    <>
      <KeyCap>⌘</KeyCap>
      <KeyCap>K</KeyCap>
    </>
  ) : (
    <>
      <KeyCap>Ctrl</KeyCap>
      <span className="shortcuts-sep" aria-hidden="true">+</span>
      <KeyCap>K</KeyCap>
    </>
  );

  const modEnterKeys = apple ? (
    <>
      <KeyCap>⌘</KeyCap>
      <KeyCap>Enter</KeyCap>
    </>
  ) : (
    <>
      <KeyCap>Ctrl</KeyCap>
      <span className="shortcuts-sep" aria-hidden="true">+</span>
      <KeyCap>Enter</KeyCap>
    </>
  );

  const modFindKeys = apple ? (
    <>
      <KeyCap>⌘</KeyCap>
      <KeyCap>F</KeyCap>
    </>
  ) : (
    <>
      <KeyCap>Ctrl</KeyCap>
      <span className="shortcuts-sep" aria-hidden="true">+</span>
      <KeyCap>F</KeyCap>
    </>
  );

  const modDrawerKeys = apple ? (
    <>
      <KeyCap>⌘</KeyCap>
      <KeyCap>B</KeyCap>
    </>
  ) : (
    <>
      <KeyCap>Ctrl</KeyCap>
      <span className="shortcuts-sep" aria-hidden="true">+</span>
      <KeyCap>B</KeyCap>
    </>
  );

  const modBootstrapKeys = apple ? (
    <>
      <KeyCap>⌘</KeyCap>
      <KeyCap>.</KeyCap>
    </>
  ) : (
    <>
      <KeyCap>Ctrl</KeyCap>
      <span className="shortcuts-sep" aria-hidden="true">+</span>
      <KeyCap>.</KeyCap>
    </>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      className="shortcuts-dialog"
      title={t("shortcutsDialogTitle")}
      titleExtra={singleOff ? <Badge tone="neutral">{t("shortcutsSingleKeyOffBadge")}</Badge> : undefined}
      description={t(singleKeyEnabled ? "shortcutsDialogDescOn" : "shortcutsDialogDescOff")}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        closeButtonRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        const target = onRestoreFocus?.();
        if (target?.isConnected) {
          event.preventDefault();
          target.focus();
        }
      }}
    >
      <div className="shortcuts-toggle-bar">
        <label className="shortcuts-toggle-label" htmlFor={toggleId}>
          <input
            id={toggleId}
            type="checkbox"
            checked={singleKeyEnabled}
            onChange={(event) => onSingleKeyChange(event.target.checked)}
          />
          <span className="shortcuts-toggle-copy">
            <strong>{t("shortcutsSingleKeyLabel")}</strong>
            <span className="shortcuts-toggle-hint">{t(apple ? "shortcutsSingleKeyHintApple" : "shortcutsSingleKeyHintOther")}</span>
          </span>
        </label>
      </div>

      <div className="shortcuts-body">
        <div className="shortcuts-grid">
          <div className="shortcuts-col">
            <section className="shortcuts-group">
              <h3>{t("shortcutsGroupGlobal")}</h3>
              <div className="shortcuts-list">
                <ShortcutRow
                  label={t("shortcutsFocusSearch")}
                  keys={(
                    <>
                      {modSearchKeys}
                      <span className="shortcuts-sep">{t("shortcutsKeyOr")}</span>
                      <KeyCap dim={singleOff}>/</KeyCap>
                    </>
                  )}
                />
                <ShortcutRow label={t("shortcutsToggleSessionDrawer")} keys={modDrawerKeys} />
                <ShortcutRow label={t("bootstrapShortcutLabel")} keys={modBootstrapKeys} />
                <ShortcutRow label={t("shortcutsNewTask")} dim={singleOff} keys={<KeyCap dim={singleOff}>C</KeyCap>} />
                <ShortcutRow label={t("shortcutsToggleDialog")} dim={singleOff} keys={<KeyCap dim={singleOff}>?</KeyCap>} />
              </div>
            </section>

            <section className="shortcuts-group">
              <h3>{t("shortcutsGroupNavigation")}</h3>
              <div className="shortcuts-list">
                <ShortcutRow
                  label={t("shortcutsGoOverview")}
                  dim={singleOff}
                  keys={(
                    <>
                      <KeyCap dim={singleOff}>G</KeyCap>
                      <span className="shortcuts-sep" aria-hidden="true">→</span>
                      <KeyCap dim={singleOff}>O</KeyCap>
                    </>
                  )}
                />
                <ShortcutRow
                  label={t("shortcutsGoTasks")}
                  dim={singleOff}
                  keys={(
                    <>
                      <KeyCap dim={singleOff}>G</KeyCap>
                      <span className="shortcuts-sep" aria-hidden="true">→</span>
                      <KeyCap dim={singleOff}>T</KeyCap>
                    </>
                  )}
                />
                <ShortcutRow
                  label={t("shortcutsGoSettings")}
                  dim={singleOff}
                  keys={(
                    <>
                      <KeyCap dim={singleOff}>G</KeyCap>
                      <span className="shortcuts-sep" aria-hidden="true">→</span>
                      <KeyCap dim={singleOff}>S</KeyCap>
                    </>
                  )}
                />
              </div>
            </section>
          </div>

          <div className="shortcuts-col">
            <section className="shortcuts-group">
              <h3>{t("shortcutsGroupBoardQueues")}</h3>
              <div className="shortcuts-list">
                <ShortcutRow label={t("shortcutsToggleBoardView")} dim={singleOff} keys={<KeyCap dim={singleOff}>V</KeyCap>} />
                <ShortcutRow
                  label={t("shortcutsQueueStep")}
                  dim={singleOff}
                  keys={(
                    <>
                      <KeyCap dim={singleOff}>J</KeyCap>
                      <span className="shortcuts-sep" aria-hidden="true">/</span>
                      <KeyCap dim={singleOff}>K</KeyCap>
                    </>
                  )}
                />
                <ShortcutRow label={t("shortcutsFocusComment")} dim={singleOff} keys={<KeyCap dim={singleOff}>R</KeyCap>} />
                <ShortcutRow label={t("shortcutsFindInSheet")} keys={modFindKeys} />
              </div>
            </section>

            <section className="shortcuts-group">
              <h3>{t("shortcutsGroupEditing")}</h3>
              <div className="shortcuts-list">
                <ShortcutRow label={t("shortcutsCloseLayer")} keys={<KeyCap>Esc</KeyCap>} />
                <ShortcutRow label={t("shortcutsPostComment")} keys={modEnterKeys} />
                <ShortcutRow label={t("shortcutsSubmitNewTask")} keys={modEnterKeys} />
                <ShortcutRow
                  label={t("shortcutsSearchNav")}
                  keys={(
                    <>
                      <KeyCap>↑</KeyCap>
                      <KeyCap>↓</KeyCap>
                      <KeyCap>Enter</KeyCap>
                    </>
                  )}
                />
              </div>
            </section>
          </div>
        </div>
      </div>

      <footer className="shortcuts-footer">
        <p className="shortcuts-safety">{t("shortcutsSafetyNote")}</p>
        <Button ref={closeButtonRef} type="button" variant="outline" onClick={() => onOpenChange(false)}>
          {t("closeDialog")}
        </Button>
      </footer>
    </Dialog>
  );
}
