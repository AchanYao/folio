import { useEffect, useRef, useState } from "react";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { explainError } from "@/lib/labels";

export function WorktreeBaseField({
  connectionId,
  cwd,
  value,
  onChange,
}: {
  connectionId: string;
  cwd: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [branches, setBranches] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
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
      setError(explainError(err));
    });
  }, [connectionId, cwd]);

  const disabled = !connectionId || cwd.trim() === "" || !listed;
  const absent = value !== "" && !branches.includes(value);
  const missing = listed && absent;
  return (
    <Field label="worktree 基线分支" hint={missing ? "当前仓库列表里没有这根分支" : undefined}>
      <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">不指定（沿用 Paseo 默认）</option>
        {absent ? <option value={value}>{missing ? `${branchLabel(value)}（当前仓库列表里没有这根分支）` : branchLabel(value)}</option> : null}
        {branches.map((branch, index) => <option key={`${branch}:${index}`} value={branch}>{branchLabel(branch)}</option>)}
      </select>
      {error ? <p className="note bad">{error}</p> : null}
    </Field>
  );
}

function branchLabel(ref: string): string {
  const slash = ref.indexOf("/");
  if (slash < 0) return `本地 ${ref}`;
  return `远端 ${ref.slice(slash + 1)}`;
}
