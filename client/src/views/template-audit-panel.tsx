import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { display, translate, type DisplayText, type Language } from "@/lib/messages";

type AuditRow = {
  id: string;
  action: string;
  actorName: string;
  origin: string;
  createdAt: string;
  diff: unknown;
};

export function TemplateAuditPanel({ templateId, language }: { templateId: string; language: Language }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  useEffect(() => {
    setOpen(false);
    setRows(null);
    setError(null);
  }, [templateId]);
  async function toggle() {
    if (open) { setOpen(false); return; }
    setOpen(true);
    setError(null);
    try {
      const result = await api.request<{ audits: AuditRow[] }>(`/api/templates/${encodeURIComponent(templateId)}/audits`);
      setRows(result.audits);
    } catch (issue) {
      setError(errorText(issue));
    }
  }
  return <section>
    <Button type="button" size="sm" variant="outline" onClick={() => void toggle()}>{translate(language, "templateAuditHeading")}</Button>
    {open ? <div className="stack">
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {rows == null && !error ? <p className="tiny">{translate(language, "templateAuditLoading")}</p> : null}
      {rows?.length === 0 ? <p className="tiny">{translate(language, "templateAuditEmpty")}</p> : null}
      {rows?.map((row) => <Disclosure key={row.id} summary={<>{row.createdAt} · {row.actorName} · {row.origin} · {row.action}</>}>
        <pre className="break tiny">{JSON.stringify(row.diff, null, 2)}</pre>
      </Disclosure>)}
    </div> : null}
  </section>;
}
