import { Label as RadixLabel } from "@radix-ui/react-label";
import type { ReactNode } from "react";

export function Field({
  label,
  children,
  required = false,
  hint,
}: {
  label: string;
  children: ReactNode;
  required?: boolean;
  hint?: string;
}) {
  return (
    <label className="field">
      <RadixLabel className="field-label">
        {label}
        {required ? <abbr className="req" title="必填">*</abbr> : null}
      </RadixLabel>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}
