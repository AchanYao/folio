import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { KeyboardEventHandler, ReactNode } from "react";
export function Dialog({
  open,
  onOpenChange,
  title,
  titleTooltip,
  titleExtra,
  description,
  children,
  className,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onKeyDown,
  lang,
  container,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  titleTooltip?: string;
  titleExtra?: ReactNode;
  description?: string;
  children: ReactNode;
  className?: string;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  lang?: string;
  container?: HTMLElement | null;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal container={container}>
        <DialogPrimitive.Overlay className="dialog-overlay" />
        <DialogPrimitive.Content lang={lang} {...(description ? {} : { "aria-describedby": undefined })} className={className ? `dialog-content ${className}` : "dialog-content"} onOpenAutoFocus={onOpenAutoFocus} onCloseAutoFocus={onCloseAutoFocus} onKeyDown={onKeyDown}>
          {titleExtra ? (
            <div className="dialog-header-row">
              <DialogPrimitive.Title className="dialog-title" title={titleTooltip}>{title}</DialogPrimitive.Title>
              {titleExtra}
            </div>
          ) : (
            <DialogPrimitive.Title className="dialog-title" title={titleTooltip}>{title}</DialogPrimitive.Title>
          )}
          {description ? <DialogPrimitive.Description className="dialog-desc">{description}</DialogPrimitive.Description> : null}
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
