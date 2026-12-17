import { display, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { useEffect, useRef, useState } from "react";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";

export function WorktreeBaseField({
  connectionId,
  cwd,
  value,
  onChange,
  emptyLabel,
  disabled: disabledProp = false,
}: {
  connectionId: string;
  cwd: string;
  value: string;
  onChange: (value: string) => void;
  emptyLabel?: string;
  disabled?: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [branches, setBranches] = useState<string[]>([]);
  const [error, setError] = useState<DisplayText | null>(null);
  const [listed, setListed] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const ticket = seq.current + 1;
    seq.current = ticket;
    if (!connectionId || cwd.trim() === "") {
      setBranches([]);
      setError(null);
      setListed(false);
      return;
    }
    setBranches([]);
    setError(null);
    setListed(false);
    const query = new URLSearchParams({ cwd });
    api.request<{ branches: string[] }>(`/api/connections/${connectionId}/branches?${query}`).then((payload) => {
      if (ticket !== seq.current) return;
      setBranches(payload.branches);
      setListed(true);
    }).catch((err: unknown) => {
      if (ticket !== seq.current) return;
      setBranches([]);
      setListed(false);
      setError(errorText(err));
    });
  }, [connectionId, cwd]);

  const disabled = disabledProp || !connectionId || cwd.trim() === "" || !listed;
  const absent = value !== "" && !branches.includes(value);
  const missing = listed && absent;
  return (
    <Field label={t("worktreeBaseBranch")} hint={missing ? t("branchNotFoundInThe") : undefined}>
      <Select aria-label={t("worktreeBaseBranch")} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">{emptyLabel ?? t("notSpecifiedUsePaseoDefault")}</option>
        {absent ? <option value={value}>{missing ? t("missingBranchOption", branchLabel(value, t)) : branchLabel(value, t)}</option> : null}
        {branches.map((branch, index) => <option key={`${branch}:${index}`} value={branch}>{branchLabel(branch, t)}</option>)}
      </Select>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
    </Field>
  );
}

function branchLabel(ref: string, t: Translator): string {
  const slash = ref.indexOf("/");
  if (slash < 0) return t("localBranch", ref);
  return t("remote", ref.slice(slash + 1));
}
