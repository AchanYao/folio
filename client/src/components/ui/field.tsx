import { useTranslator } from "@/lib/language";
import { Label as RadixLabel } from "@radix-ui/react-label";
import { cloneElement, useId, useState, type FormEvent, type ReactElement, type ReactNode } from "react";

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
  const t = useTranslator();
  return (
    <label className="field">
      <RadixLabel className="field-label">
        {label}
        {required ? <abbr className="req" title={t("required")}>*</abbr> : null}
      </RadixLabel>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
type ConstraintIssue = ["missingFieldValue" | "invalidFieldValue"] | ["wholeNumberInRange", number, number];

function constraintIssue(control: Control): ConstraintIssue {
  if (control.validity.valueMissing) return ["missingFieldValue"];
  if (control instanceof HTMLInputElement && control.type === "number" && control.min && control.max) {
    return ["wholeNumberInRange", Number(control.min), Number(control.max)];
  }
  return ["invalidFieldValue"];
}

export function ConstraintField({ label, prefix, hint, required = false, children }: {
  label: string;
  prefix?: ReactNode;
  hint?: string;
  required?: boolean;
  children: ReactElement<{
    id?: string;
    "aria-invalid"?: boolean;
    "aria-describedby"?: string;
    onInput?: (event: FormEvent<Control>) => void;
    onInvalid?: (event: FormEvent<Control>) => void;
  }>;
}) {
  const t = useTranslator();
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const [issue, setIssue] = useState<ConstraintIssue | null>(null);
  const error = issue && (issue[0] === "wholeNumberInRange" ? t(issue[0], issue[1], issue[2]) : t(issue[0]));
  return (
    <div className="field">
      <RadixLabel className="field-label" htmlFor={id}>
        {label}
        {required ? <abbr className="req" title={t("required")}>*</abbr> : null}
      </RadixLabel>
      {prefix}
      {cloneElement(children, {
        id,
        "aria-invalid": issue ? true : undefined,
        "aria-describedby": hint ? (issue ? `${hintId} ${errorId}` : hintId) : (issue ? errorId : undefined),
        onInvalid(event) {
          // Only replace browser feedback; native constraints still block submission.
          event.preventDefault();
          const control = event.currentTarget;
          setIssue(constraintIssue(control));
          const firstInvalid = control.form?.querySelector("input:invalid, select:invalid, textarea:invalid");
          if (!firstInvalid || firstInvalid === control) control.focus();
        },
        onInput(event) {
          if (issue) setIssue(event.currentTarget.validity.valid ? null : constraintIssue(event.currentTarget));
        },
      })}
      {hint ? <span id={hintId} className="field-hint">{hint}</span> : null}
      {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
    </div>
  );
}
