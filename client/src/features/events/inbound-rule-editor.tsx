import { useState } from "react";
import type { RoutingRule } from "@shared/dto/events";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useTranslator } from "@/lib/language";
import { message, type DisplayText } from "@/lib/messages";
import { projectOptionText } from "@/lib/project-label";

export type PayloadRow = {
  key: string;
  valueType: "string" | "number" | "boolean";
  value: string;
};

export type RuleDraft = {
  key: string;
  eventTypes: string[];
  labelsAny: string[];
  authors: string[];
  titleContains: string;
  priorities: string[];
  payloadRows: PayloadRow[];
  catchAll: boolean;
  action: "create_or_update" | "comment_only" | "ignore";
  projectId: string;
  templateId: string;
  autoStart: "" | "true" | "false";
};

let ruleSeq = 0;

export function blankRule(): RuleDraft {
  ruleSeq += 1;
  return {
    key: `rule_${ruleSeq}`,
    eventTypes: [],
    labelsAny: [],
    authors: [],
    titleContains: "",
    priorities: [],
    payloadRows: [],
    catchAll: false,
    action: "create_or_update",
    projectId: "",
    templateId: "",
    autoStart: "",
  };
}

export function fromRule(rule: RoutingRule): RuleDraft {
  ruleSeq += 1;
  const match = rule.match;
  const catchAll = !match || !(
    match.eventTypes?.length
    || match.labelsAny?.length
    || match.authors?.length
    || match.titleContains
    || match.priorities?.length
    || (match.payloadEquals && Object.keys(match.payloadEquals).length > 0)
  );
  return {
    key: `rule_${ruleSeq}`,
    eventTypes: match?.eventTypes ? [...match.eventTypes] : [],
    labelsAny: match?.labelsAny ? [...match.labelsAny] : [],
    authors: match?.authors ? [...match.authors] : [],
    titleContains: match?.titleContains ?? "",
    priorities: match?.priorities ? [...match.priorities] : [],
    payloadRows: payloadRowsFrom(match?.payloadEquals ?? null),
    catchAll,
    action: rule.action ?? "create_or_update",
    projectId: rule.projectId ?? "",
    templateId: rule.templateId ?? "",
    autoStart: rule.autoStart === undefined ? "" : rule.autoStart ? "true" : "false",
  };
}

export function rulePayload(rule: RuleDraft): { rule: RoutingRule } | { error: DisplayText } {
  const next: RoutingRule = { action: rule.action };
  if (!rule.catchAll) {
    const match: NonNullable<RoutingRule["match"]> = {};
    const eventTypes = cleanTokens(rule.eventTypes);
    const labelsAny = cleanTokens(rule.labelsAny);
    const authors = cleanTokens(rule.authors);
    const priorities = cleanTokens(rule.priorities);
    const payload = payloadRecord(rule.payloadRows);
    if ("error" in payload) return payload;
    if (eventTypes.length) match.eventTypes = eventTypes;
    if (labelsAny.length) match.labelsAny = labelsAny;
    if (authors.length) match.authors = authors;
    if (rule.titleContains.trim()) match.titleContains = rule.titleContains.trim();
    if (priorities.length) match.priorities = priorities;
    if (payload.value) match.payloadEquals = payload.value;
    if (Object.keys(match).length === 0) return { error: message("eventNoMatch") };
    next.match = match;
  }
  if (rule.projectId) next.projectId = rule.projectId;
  if (rule.templateId) next.templateId = rule.templateId;
  if (rule.autoStart === "true") next.autoStart = true;
  if (rule.autoStart === "false") next.autoStart = false;
  return { rule: next };
}

export function GithubEventGuide() {
  const t = useTranslator();
  return (
    <Disclosure summary={t("eventGithubGuideTitle")} meta={t("eventGithubGuideMeta")}>
      <div className="stack">
        <div className="stack">
          <div className="field-label">{t("eventGithubGuideEventsLabel")}</div>
          <p className="tiny break">
            <span>{t("eventGithubGuideEventsIssuesPr")}</span>
            <code className="mono">
              issue.opened, issue.reopened, issue.closed, issue.commented, mr.opened, mr.ready_for_review, mr.reopened, mr.converted_to_draft, mr.merged, mr.closed
            </code>
          </p>
          <p className="tiny break">
            <span>{t("eventGithubGuideEventsReview")}</span>
            <code className="mono">
              mr.review_changes_requested, mr.review_approved, mr.review_commented, mr.review_comment
            </code>
          </p>
          <p className="tiny break">
            <span>{t("eventGithubGuideEventsCi")}</span>
            <code className="mono">
              ci.workflow_failed, ci.workflow_succeeded, ci.check_suite_failed, ci.check_run_failed
            </code>
          </p>
          <p className="tiny break">
            <span>{t("eventGithubGuideEventsReleaseSecurity")}</span>
            <code className="mono">
              release.published, release.prereleased, security.dependabot_opened, security.code_scanning_opened
            </code>
          </p>
        </div>
        <div className="stack">
          <div className="field-label">{t("eventGithubGuideMetaLabel")}</div>
          <p className="tiny break">
            <span>{t("eventGithubGuideMetaCommon")}</span>
            <code className="mono">
              folio.repo, folio.event, folio.action, folio.branch, folio.headBranch, folio.baseBranch, folio.sha
            </code>
          </p>
          <p className="tiny break">
            <span>{t("eventGithubGuideMetaState")}</span>
            <code className="mono">
              folio.draft, folio.merged, folio.isPullRequest, folio.sender, folio.isBot, folio.authorIsBot, folio.senderIsBot
            </code>
          </p>
          <p className="tiny break">
            <span>{t("eventGithubGuideMetaCiSecurity")}</span>
            <code className="mono">
              folio.conclusion, folio.workflow, folio.workflowId, folio.appSlug, folio.appId, folio.severity
            </code>
          </p>
        </div>
        <p className="tiny">{t("eventGithubGuideDryRunNote")}</p>
      </div>
    </Disclosure>
  );
}

export function InboundRuleCard({
  rule,
  projects,
  templates,
  onChange,
  onDelete,
}: {
  rule: RuleDraft;
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  onChange: (patch: Partial<RuleDraft>) => void;
  onDelete: () => void;
}) {
  const t = useTranslator();
  return (
    <fieldset className="stage-box">
      <legend>{rule.action}</legend>
      <label className="tiny">
        <input type="checkbox" checked={rule.catchAll} onChange={(event) => onChange({ catchAll: event.target.checked })} />
        {" "}{t("eventCatchAll")}
      </label>
      {rule.catchAll ? <p className="tiny">{t("eventCatchAllHelp")}</p> : <p className="tiny">{t("eventConditionsHelp")}</p>}
      <TokenList label={t("eventEventTypes")} values={rule.eventTypes} onChange={(eventTypes) => onChange({ eventTypes })} />
      <TokenList label={t("eventLabelsAny")} values={rule.labelsAny} onChange={(labelsAny) => onChange({ labelsAny })} />
      <TokenList label={t("eventAuthorsAny")} values={rule.authors} onChange={(authors) => onChange({ authors })} />
      <Field label={t("eventTitleContains")}>
        <input value={rule.titleContains} onChange={(event) => onChange({ titleContains: event.target.value })} />
      </Field>
      <TokenList label={t("eventPriorities")} values={rule.priorities} onChange={(priorities) => onChange({ priorities })} />
      <PayloadEditor rows={rule.payloadRows} onChange={(payloadRows) => onChange({ payloadRows })} />
      <Field label={t("eventAction")}>
        <Select value={rule.action} onChange={(event) => onChange({ action: event.target.value as RuleDraft["action"] })}>
          <option value="create_or_update">{t("eventActionUpsert")}</option>
          <option value="comment_only">{t("eventActionComment")}</option>
          <option value="ignore">{t("eventActionIgnore")}</option>
        </Select>
      </Field>
      <Field label={t("eventTargetProject")}>
        <Select value={rule.projectId} onChange={(event) => onChange({ projectId: event.target.value })}>
          <option value="">{t("eventUseSourceDefault")}</option>
          {projects
            .filter((item) => !item.archivedAt || item.id === rule.projectId)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {projectOptionText(item.name, item.isDefault, t("defaultProjectMark"), Boolean(item.archivedAt), t("archivedProjectMark"))}
              </option>
            ))}
        </Select>
      </Field>
      <Field label={t("eventTargetTemplate")}>
        <Select value={rule.templateId} onChange={(event) => onChange({ templateId: event.target.value })}>
          <option value="">{t("eventUseSourceDefault")}</option>
          {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </Field>
      <Field label={t("eventRuleAutoStart")}>
        <Select value={rule.autoStart} onChange={(event) => onChange({ autoStart: event.target.value as RuleDraft["autoStart"] })}>
          <option value="">{t("eventInheritSource")}</option>
          <option value="true">{t("eventAutoStartOn")}</option>
          <option value="false">{t("eventAutoStartOff")}</option>
        </Select>
      </Field>
      <Button type="button" size="sm" variant="ghost" onClick={onDelete}>{t("eventDeleteRule")}</Button>
    </fieldset>
  );
}

function cleanTokens(values: string[]): string[] {
  return values.map((item) => item.trim()).filter((item) => item.length > 0);
}

function payloadRowsFrom(record: Record<string, string | number | boolean> | null): PayloadRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    key,
    valueType: typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string",
    value: typeof value === "boolean" ? (value ? "true" : "false") : String(value),
  }));
}

function payloadRecord(rows: PayloadRow[]): { value: Record<string, string | number | boolean> | null } | { error: DisplayText } {
  const filled = rows.filter((row) => row.key.trim() !== "" || row.value.trim() !== "");
  if (filled.length === 0) return { value: null };
  const record: Record<string, string | number | boolean> = {};
  const seen = new Set<string>();
  for (const row of filled) {
    const key = row.key.trim();
    if (!key) return { error: message("eventPayloadNeedsKey") };
    if (seen.has(key)) return { error: message("eventPayloadDuplicate", key) };
    seen.add(key);
    if (row.valueType === "number") {
      const trimmed = row.value.trim();
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed) || !Number.isFinite(Number(trimmed))) {
        return { error: message("eventPayloadBadNumber", key) };
      }
      record[key] = Number(trimmed);
    } else if (row.valueType === "boolean") {
      if (row.value !== "true" && row.value !== "false") return { error: message("eventPayloadBadBoolean", key) };
      record[key] = row.value === "true";
    } else {
      record[key] = row.value;
    }
  }
  return { value: record };
}

function TokenList({ label, values, onChange }: { label: string; values: string[]; onChange: (next: string[]) => void }) {
  const t = useTranslator();
  const [draft, setDraft] = useState("");
  return (
    <Field label={label}>
      <div className="stack">
        {values.length > 0 ? (
          <div className="token-editor">
            {values.map((item, index) => (
              <span key={`${index}:${item}`} className="chip">
                {item}
                <button type="button" aria-label={t("eventRemoveToken", label, item)} onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}>×</button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="inline-add">
          <input
            aria-label={t("eventNewValue", label)}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key !== "Enter") return;
              event.preventDefault();
              const next = draft.trim();
              if (!next) return;
              onChange([...values, next]);
              setDraft("");
            }}
          />
          <button
            type="button"
            onClick={() => {
              const next = draft.trim();
              if (!next) return;
              onChange([...values, next]);
              setDraft("");
            }}
          >
            {t("eventAdd")}
          </button>
        </div>
      </div>
    </Field>
  );
}

function PayloadEditor({ rows, onChange }: { rows: PayloadRow[]; onChange: (next: PayloadRow[]) => void }) {
  const t = useTranslator();
  function patch(index: number, next: Partial<PayloadRow>) {
    onChange(rows.map((row, itemIndex) => itemIndex === index ? { ...row, ...next } : row));
  }
  return (
    <Field label={t("eventPayloadEquals")}>
      <div className="stack">
        {rows.map((row, index) => (
          <div key={index} className="payload-row">
            <input aria-label={t("eventPayloadKey", index + 1)} value={row.key} onChange={(event) => patch(index, { key: event.target.value })} />
            <Select
              aria-label={t("eventPayloadType", index + 1)}
              value={row.valueType}
              onChange={(event) => {
                const valueType = event.target.value as PayloadRow["valueType"];
                const value = valueType === "boolean" && row.value !== "true" && row.value !== "false" ? "true" : row.value;
                patch(index, { valueType, value });
              }}
            >
              <option value="string">{t("eventText")}</option>
              <option value="number">{t("eventNumber")}</option>
              <option value="boolean">{t("eventBoolean")}</option>
            </Select>
            {row.valueType === "boolean" ? (
              <Select aria-label={t("eventPayloadValue", index + 1)} value={row.value === "false" ? "false" : "true"} onChange={(event) => patch(index, { value: event.target.value })}>
                <option value="true">true</option>
                <option value="false">false</option>
              </Select>
            ) : (
              <input aria-label={t("eventPayloadValue", index + 1)} value={row.value} onChange={(event) => patch(index, { value: event.target.value })} />
            )}
            <button type="button" aria-label={t("eventRemovePayload", row.key || index + 1)} onClick={() => onChange(rows.filter((_, itemIndex) => itemIndex !== index))}>×</button>
          </div>
        ))}
        <button type="button" onClick={() => onChange([...rows, { key: "", valueType: "string", value: "" }])}>{t("eventAdd")}</button>
      </div>
    </Field>
  );
}
