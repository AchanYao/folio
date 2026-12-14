import type { TemplateDiff } from "@shared/template-diff";
import { translate, type Language } from "@/lib/messages";

export type TemplateImportImpacts = {
  projectDefaults: Array<{ id: string; name: string }>;
  eventSourceDefaults: Array<{ id: string; name: string }>;
  eventSourceRoutingRules: Array<{ id: string; name: string; matchedRulesCount: number }>;
  unboundPreferenceTaskCount: number;
  boundTaskCount: number;
};

const STAGE_OP = {
  add: "migrationAdded",
  remove: "migrationRemoved",
  move: "migrationReordered",
  change: "migrationUpdated",
} as const;

export function TemplateImportDiff({
  language,
  diff,
  impacts,
  localOverridePositions,
}: {
  language: Language;
  diff: TemplateDiff;
  impacts: TemplateImportImpacts | null;
  localOverridePositions: number[];
}) {
  const text = (key: typeof STAGE_OP[keyof typeof STAGE_OP]) => translate(language, key);
  return <div className="stack">
    <p className="note">{translate(language, "templateImportPreviewOnly")}</p>
    <p className="tiny">{translate(language, "templateImportKeepCatalog")}</p>
    {localOverridePositions.length > 0 ? <p className="note">{translate(language, "templateImportLocalOverride")} {localOverridePositions.map((position) => position + 1).join("、")}</p> : null}
    <h3>{translate(language, "migrationPolicyChanges")}</h3>
    {diff.policy.length === 0 ? <p className="tiny">{translate(language, "migrationNoChanges")}</p> : <ul className="plain-list">
      {diff.policy.map((change) => <li key={change.field}><strong>{change.field}</strong> {shown(change.before)} → {shown(change.after)}</li>)}
    </ul>}
    <h3>{translate(language, "migrationStageChanges")}</h3>
    {diff.stages.length === 0 ? <p className="tiny">{translate(language, "migrationNoStageChanges")}</p> : <ul className="plain-list">
      {diff.stages.map((change, index) => <li key={`${change.op}-${index}`}>
        <strong>{text(STAGE_OP[change.op])}</strong> {change.op === "move" ? `${change.from + 1} → ${change.to + 1} ${change.name}` : `${change.position + 1}. ${change.name}`}
        {"highlights" in change && change.highlights.length > 0 ? <span className="tiny"> {change.highlights.join(" · ")}</span> : null}
      </li>)}
    </ul>}
    <h3>受影响范围</h3>
    <ul className="plain-list">
      <li>项目默认模板 {impacts?.projectDefaults.map((item) => item.name).join("、") || "无"}</li>
      <li>事件源默认模板 {impacts?.eventSourceDefaults.map((item) => item.name).join("、") || "无"}</li>
      <li>事件源路由 {impacts?.eventSourceRoutingRules.map((item) => `${item.name}（${item.matchedRulesCount}）`).join("、") || "无"}</li>
      <li>未绑定在途任务 {impacts?.unboundPreferenceTaskCount ?? 0}，已绑定在途任务 {impacts?.boundTaskCount ?? 0}</li>
    </ul>
  </div>;
}

function shown(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "preview" in value && typeof value.preview === "string") return value.preview;
  return JSON.stringify(value);
}
