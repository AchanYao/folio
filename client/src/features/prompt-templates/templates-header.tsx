import type { ReactNode } from "react";
import { useTranslator } from "@/lib/language";
import type { TemplatesTab } from "@/lib/page-route";

export function TemplatesHeader({ tab, onTab, children }: { tab: TemplatesTab; onTab?: (tab: TemplatesTab) => void; children: ReactNode }) {
  const t = useTranslator();
  return <header className="page-head templates-page-head">
    <div>
      <div className="templates-page-title">
        <h2>{t("templatesPageTitle")}</h2>
        <div className="seg" role="group" aria-label={t("templatesPageTitle")}>
          <button type="button" aria-pressed={tab === "workflows"} onClick={() => onTab?.("workflows")}>{t("templatesWorkflowsTab")}</button>
          <button type="button" aria-pressed={tab === "prompts"} onClick={() => onTab?.("prompts")}>{t("promptTemplatesTab")}</button>
        </div>
      </div>
      {tab === "prompts" ? <p className="muted roles-subtitle">{t("promptTemplatesSubtitle")}</p> : null}
    </div>
    <div className="detail-actions">{children}</div>
  </header>;
}
