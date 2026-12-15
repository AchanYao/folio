import { workflowTemplateDocsUrl, type WorkflowDocsSection } from "@/lib/docs";
import { translate, type Language } from "@/lib/messages";

const DOC_LINK_TEXT = {
  "send-back": "templateSendBackDocs",
  "auto-archive": "templateArchiveDocs",
  "reuse-stage-agent": "templateReuseDocs",
  "workspace-isolation": "templateWorkspaceDocs",
  delay: "templateDelayDocs",
} as const;

export function TemplateDocsLink({ language, section }: { language: Language; section?: WorkflowDocsSection }) {
  return (
    <a className="tiny whitespace-nowrap underline underline-offset-2" lang={language} href={workflowTemplateDocsUrl(language, section)} target="_blank" rel="noopener noreferrer">
      {translate(language, section ? DOC_LINK_TEXT[section] : "templateRulesDocs")} <span aria-hidden="true">↗</span>
    </a>
  );
}

export function PolicyOption({ id, label, checked, onChange, hint, interaction, language, section }: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint: string;
  interaction?: string;
  language: Language;
  section: WorkflowDocsSection;
}) {
  return (
    <div className="min-w-0" lang={language}>
      <label className="template-archive-option">
        <input type="checkbox" checked={checked} aria-labelledby={`${id}-label`} aria-describedby={checked ? `${id}-hint` : undefined}
          onChange={(event) => onChange(event.target.checked)} />
        <span id={`${id}-label`}>{label}</span>
      </label>
      {checked ? <small id={`${id}-hint`} className="tiny block ps-5">
        {hint}{interaction ? ` ${interaction}` : null}{" "}<TemplateDocsLink language={language} section={section} />
      </small> : null}
    </div>
  );
}
