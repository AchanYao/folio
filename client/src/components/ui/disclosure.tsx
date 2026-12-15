import { ChevronRight } from "lucide-react";
import {
  forwardRef,
  useState,
  type DetailsHTMLAttributes,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { cn } from "@/lib/utils";

export interface DisclosureProps extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, "onToggle"> {
  summary: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onToggle?: (event: SyntheticEvent<HTMLDetailsElement>) => void;
}

export const Disclosure = forwardRef<HTMLDetailsElement, DisclosureProps>(function Disclosure(
  { summary, meta, open, defaultOpen = false, onOpenChange, onToggle, className, children, ...props },
  ref,
) {
  const controlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const currentOpen = controlled ? open : uncontrolledOpen;

  return (
    <details
      {...props}
      ref={ref}
      className={cn("ui-disclosure", className)}
      open={currentOpen}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (!controlled) setUncontrolledOpen(next);
        if (next !== currentOpen) onOpenChange?.(next);
        onToggle?.(event);
      }}
    >
      <summary
        className="ui-disclosure-summary"
        onClickCapture={(event) => {
          if (!controlled) return;
          // Capture preventDefault keeps native <details> from flipping its DOM open
          // state before React reconciles the controlled prop.
          event.preventDefault();
          onOpenChange?.(!currentOpen);
        }}
      >
        <ChevronRight className="ui-disclosure-chevron" size={14} aria-hidden="true" />
        <span className="ui-disclosure-title">{summary}</span>
        {meta !== undefined && meta !== null && meta !== false
          ? <span className="ui-disclosure-meta">{meta}</span>
          : null}
      </summary>
      <div className="ui-disclosure-body">{children}</div>
    </details>
  );
});