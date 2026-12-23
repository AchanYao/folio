import type { TemplateDiff } from "@shared/template-diff";
import type { TemplateImportRoleMatch } from "@shared/template-share";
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
  roleMatches = [],
}: {
  language: Language;
  diff: TemplateDiff;
  impacts: TemplateImportImpacts | null;
  localOverridePositions: number[];
  roleMatches?: TemplateImportRoleMatch[];
}) {
  const text = (key: typeof STAGE_OP[keyof typeof STAGE_OP]) => translate(language, key);
  const separator = language === "en" ? ", " : "、";
  const none = translate(language, "templateImportImpactNone");
  const projectNames = impacts?.projectDefaults.map((item) => item.name) ?? [];
  const sourceNames = impacts?.eventSourceDefaults.map((item) => item.name) ?? [];
  const routes = impacts?.eventSourceRoutingRules.map((item) => translate(language, "templateImportRouteItem", item.name, item.matchedRulesCount)) ?? [];
  const hasPreservedRoles = roleMatches.some((item) => item.status === "preserved");
  const visibleRoleMatches = roleMatches.filter((item) => item.status === "preserved" || item.status === "changed" || item.status === "unmatched");
  return <div className="stack">
    <p className="note">{translate(language, "templateImportPreviewOnly")}{hasPreservedRoles ? ` ${translate(language, "templateImportKeepRolesNote")}` : ""}</p>
    <p className="tiny">{translate(language, "templateImportKeepCatalog")}</p>
    {localOverridePositions.length > 0 ? <p className="note">{translate(language, "templateImportLocalOverride")} {localOverridePositions.map((position) => position + 1).join(separator)}</p> : null}
    {visibleRoleMatches.length > 0 ? (
      <ul className="plain-list">
        {visibleRoleMatches.map((item) => (
          <li key={`role-${item.position}`} className="break">
            <strong>{item.position + 1}. {item.stageName}</strong>{" "}
            {item.status === "preserved"
              ? translate(language, "templateImportRolePreserved", item.matchedRoleName ?? translate(language, "roleDeletedLabel"))
              : item.status === "unmatched"
                ? translate(language, "templateImportRoleUnmatchedUpdate", item.roleName ?? "")
                : translate(
                    language,
                    "templateImportRoleChanged",
                    item.previousRoleName ?? translate(language, "templateImportRoleNone"),
                    item.matchedRoleName ?? translate(language, "templateImportRoleNone"),
                  )}
          </li>
        ))}
      </ul>
    ) : null}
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
    <h3>{translate(language, "templateImportImpactHeading")}</h3>
    <ul className="plain-list">
      <li>{translate(language, "templateImportImpactProjects", projectNames.length === 0 ? none : projectNames.join(separator))}</li>
      <li>{translate(language, "templateImportImpactSources", sourceNames.length === 0 ? none : sourceNames.join(separator))}</li>
      <li>{translate(language, "templateImportImpactRoutes", routes.length === 0 ? none : routes.join(separator))}</li>
      <li>{translate(language, "templateImportImpactTasks", impacts?.unboundPreferenceTaskCount ?? 0, impacts?.boundTaskCount ?? 0)}</li>
    </ul>
  </div>;
}

function shown(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "preview" in value && typeof value.preview === "string") return value.preview;
  return JSON.stringify(value);
}
