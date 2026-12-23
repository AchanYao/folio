import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { ROLE_MAX_COUNT, ROLE_SYSTEM_PROMPT_MAX_LENGTH, type RoleDto, type RoleReferencesDto } from "@shared/dto/role";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify } from "@/components/ui/feedback";
import { DeleteRoleDialog } from "@/features/roles/delete-role-dialog";
import { RoleForm, validateRoleDraft, type RoleDraft } from "@/features/roles/role-form";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText, taskStatusLabel } from "@/lib/labels";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

function blankRoleDraft(): RoleDraft {
  return { id: null, version: null, name: "", description: "", systemPrompt: "" };
}

function draftFromRole(role: RoleDto): RoleDraft {
  return {
    id: role.id,
    version: role.version,
    name: role.name,
    description: role.description,
    systemPrompt: role.systemPrompt,
  };
}

function refCountSummary(role: Pick<RoleDto, "templateStageCount" | "activeTaskStageCount">, t: Translator): string {
  const templates = role.templateStageCount;
  const tasks = role.activeTaskStageCount;
  if (templates === 0 && tasks === 0) return t("roleUnused");
  if (templates > 0 && tasks > 0) return t("roleRefCounts", templates, tasks);
  if (templates > 0) return t("roleRefTemplatesOnly", templates);
  return t("roleRefTasksOnly", tasks);
}

function statusTone(status: string): "primary" | "warning" | "danger" | "neutral" | "success" {
  if (status === "in_progress") return "primary";
  if (status === "awaiting_review") return "warning";
  if (status === "blocked") return "danger";
  if (status === "done") return "success";
  return "neutral";
}

export function Roles({
  onOpenTask,
  onChanged,
}: {
  onOpenTask?: (taskId: string) => void;
  onChanged?: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [roles, setRoles] = useState<RoleDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<RoleDraft | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [pageError, setPageError] = useState<DisplayText | null>(null);
  const [formError, setFormError] = useState<DisplayText | null>(null);
  const [conflictLatestVersion, setConflictLatestVersion] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [references, setReferences] = useState<RoleReferencesDto | null>(null);
  const [referencesError, setReferencesError] = useState<DisplayText | null>(null);
  const [referencesLoading, setReferencesLoading] = useState(false);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const listTicket = useRef(0);

  const selected = roles.find((item) => item.id === selectedId) ?? roles[0] ?? null;

  const loadRoles = useCallback(async (selectAfter?: string) => {
    const ticket = ++listTicket.current;
    const payload = await api.request<{ roles: RoleDto[] }>("/api/roles");
    if (ticket !== listTicket.current) return payload.roles;
    setRoles(payload.roles);
    if (selectAfter) {
      setSelectedId(selectAfter);
    } else {
      setSelectedId((current) => (current && payload.roles.some((item) => item.id === current) ? current : payload.roles[0]?.id ?? null));
    }
    return payload.roles;
  }, []);

  useEffect(() => {
    loadRoles().catch((err: unknown) => setPageError(errorText(err)));
  }, [loadRoles]);

  const activeViewRoleId = draft ? null : selected?.id ?? null;

  useEffect(() => {
    if (!activeViewRoleId) {
      setReferences(null);
      setReferencesError(null);
      setReferencesLoading(false);
      return;
    }
    let cancelled = false;
    setReferencesLoading(true);
    setReferencesError(null);
    api.request<RoleReferencesDto>(`/api/roles/${encodeURIComponent(activeViewRoleId)}/references`).then(
      (data) => {
        if (cancelled) return;
        setReferences(data);
        setReferencesLoading(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setReferences(null);
        setReferencesError(errorText(err));
        setReferencesLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [activeViewRoleId, selected?.updatedAt]);

  function openNew() {
    setFormError(null);
    setConflictLatestVersion(null);
    setDraft(blankRoleDraft());
    setMobileDetail(true);
  }

  function openEdit(role: RoleDto) {
    setFormError(null);
    setConflictLatestVersion(null);
    setDraft(draftFromRole(role));
    setMobileDetail(true);
  }

  function selectRole(role: RoleDto) {
    setSelectedId(role.id);
    setDraft(null);
    setFormError(null);
    setConflictLatestVersion(null);
    setMobileDetail(true);
  }

  async function saveDraft() {
    if (!draft || busy) return;
    const validation = validateRoleDraft(draft);
    if (validation) {
      setFormError(validation);
      return;
    }
    setBusy(true);
    setFormError(null);
    setConflictLatestVersion(null);
    try {
      if (draft.id === null) {
        const created = await api.request<{ role: RoleDto }>("/api/roles", {
          method: "POST",
          body: JSON.stringify({
            name: draft.name.trim(),
            description: draft.description.trim(),
            systemPrompt: draft.systemPrompt.trim(),
          }),
        });
        await loadRoles(created.role.id);
        setDraft(null);
        setMobileDetail(true);
        notify(message("roleCreated"));
        onChanged?.();
      } else {
        const saved = await api.request<{ role: RoleDto }>(`/api/roles/${encodeURIComponent(draft.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            version: draft.version,
            name: draft.name.trim(),
            description: draft.description.trim(),
            systemPrompt: draft.systemPrompt.trim(),
          }),
        });
        await loadRoles(saved.role.id);
        setDraft(null);
        setMobileDetail(true);
        notify(message("roleSaved"));
        onChanged?.();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "conflict" && draft.id) {
        const refreshed = await loadRoles().catch(() => null);
        const latest = refreshed?.find((item) => item.id === draft.id);
        if (latest) {
          setConflictLatestVersion(latest.version);
          setFormError(message("roleConflictBanner", latest.version));
        } else {
          setFormError(errorText(err));
        }
      } else {
        setFormError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack page-wrap wide roles-page">
      <header className="page-head">
        <div>
          <h2>{t("roles")}</h2>
          <p className="muted roles-subtitle">{t("rolesSubtitle")}</p>
        </div>
        <div className="detail-actions">
          <Button type="button" disabled={busy || roles.length >= ROLE_MAX_COUNT} onClick={openNew}>
            {t("roleNew")}
          </Button>
        </div>
      </header>
      {pageError ? <p className="note bad" role="alert">{display(pageError, language)}</p> : null}
      <div className="master roles-master" data-mobile-view={mobileDetail ? "detail" : "list"}>
        <section className="panel roles-list-panel">
          <div className="pool-head">
            <h3 id="role-list-heading" tabIndex={-1}>{t("roleListHeading")}</h3>
            <span className="tiny tabular-nums">{t("roleCountCap", roles.length, ROLE_MAX_COUNT)}</span>
          </div>
          {roles.length === 0 ? (
            <p className="tiny">{t("roleEmptyList")}</p>
          ) : (
            roles.map((item) => {
              const active = (draft ? draft.id : selected?.id) === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="row-link role-row"
                  data-active={active}
                  onClick={() => selectRole(item)}
                >
                  <div className="row-title">{item.name}</div>
                  {item.description ? <div className="tiny role-row-desc">{item.description}</div> : null}
                  <div className="tiny tabular-nums">{refCountSummary(item, t)}</div>
                </button>
              );
            })
          )}
        </section>

        <section className="panel roles-detail-panel">
          <div className="roles-mobile-back">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setMobileDetail(false);
                if (draft && draft.id === null) setDraft(null);
              }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              {t("roleBackToList")}
            </Button>
          </div>
          {draft ? (
            <RoleForm
              draft={draft}
              busy={busy}
              error={formError}
              conflictLatestVersion={conflictLatestVersion}
              onChange={(next) => {
                setDraft(next);
                if (formError && conflictLatestVersion === null) setFormError(null);
              }}
              onAdoptLatestVersion={() => {
                if (conflictLatestVersion === null) return;
                setDraft((current) => (current ? { ...current, version: conflictLatestVersion } : current));
                setConflictLatestVersion(null);
                setFormError(null);
              }}
              onSave={() => void saveDraft()}
              onCancel={() => {
                setDraft(null);
                setFormError(null);
                setConflictLatestVersion(null);
              }}
            />
          ) : selected ? (
            <div className="section">
              <div className="pool-head">
                <div className="role-detail-heading">
                  <strong className="break role-detail-title">{selected.name}</strong>
                  <span className="tiny tabular-nums">{t("roleVersionUpdated", selected.version, formatWhen(selected.updatedAt, language))}</span>
                </div>
                <div className="detail-actions">
                  <Button type="button" size="sm" variant="outline" onClick={() => openEdit(selected)}>
                    {t("roleEdit")}
                  </Button>
                  <Button
                    ref={deleteTrigger}
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="role-delete-btn"
                    onClick={() => setDeleting({ id: selected.id, name: selected.name })}
                  >
                    {t("roleDelete")}
                  </Button>
                </div>
              </div>
              <p className="muted break">{selected.description || t("roleNoDescription")}</p>
              <div className="role-prompt-section">
                <div className="pool-head">
                  <span className="role-section-label">{t("roleSystemPromptLabel")}</span>
                  <span className="tiny tabular-nums">
                    {t("roleSystemPromptChars", selected.systemPrompt.length.toLocaleString(), ROLE_SYSTEM_PROMPT_MAX_LENGTH.toLocaleString())}
                  </span>
                </div>
                <pre className="role-prompt-preview">{selected.systemPrompt}</pre>
                <p className="tiny">{t("rolePromptInjectionHint")}</p>
              </div>
              <Disclosure
                defaultOpen={selected.templateStageCount + selected.activeTaskStageCount > 0}
                summary={t("roleReferencesHeading")}
                meta={<span className="tabular-nums">{refCountSummary(selected, t)}</span>}
              >
                {referencesLoading ? <p className="tiny" role="status">{t("roleReferencesLoading")}</p> : null}
                {referencesError ? <p className="note bad" role="alert">{t("roleReferencesLoadFailed", display(referencesError, language))}</p> : null}
                {!referencesLoading && !referencesError && references ? (
                  references.templateStages.length === 0 && references.activeTaskStages.length === 0 ? (
                    <p className="tiny">{t("roleReferencesEmpty")}</p>
                  ) : (
                    <div className="stack">
                      {references.templateStages.length > 0 ? (
                        <div className="role-ref-group">
                          <h4 className="tiny">{t("roleReferencesTemplates", references.templateStages.length)}</h4>
                          <ul className="plain-list">
                            {references.templateStages.map((item) => (
                              <li key={`${item.templateId}:${item.stageId}`} className="break">
                                {t("roleReferencesStageItem", item.templateName, item.position + 1, item.stageName)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {references.activeTaskStages.length > 0 ? (
                        <div className="role-ref-group">
                          <h4 className="tiny">{t("roleReferencesTasks", references.activeTaskStages.length)}</h4>
                          <ul className="plain-list">
                            {references.activeTaskStages.map((item) => (
                              <li key={`${item.taskId}:${item.stageId}`} className="role-ref-task-row">
                                {onOpenTask ? (
                                  <button type="button" className="linkish break" onClick={() => onOpenTask(item.taskId)}>
                                    {t("roleReferencesStageItem", item.taskTitle, item.position + 1, item.stageName)}
                                  </button>
                                ) : (
                                  <span className="break">{t("roleReferencesStageItem", item.taskTitle, item.position + 1, item.stageName)}</span>
                                )}
                                <Badge tone={statusTone(item.taskStatus)}>{taskStatusLabel(item.taskStatus, language)}</Badge>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  )
                ) : null}
              </Disclosure>
            </div>
          ) : (
            <div className="empty">
              <h2>{t("roleChooseOrCreate")}</h2>
            </div>
          )}
        </section>
      </div>
      <DeleteRoleDialog
        target={deleting}
        triggerRef={deleteTrigger}
        onClose={() => setDeleting(null)}
        onDeleted={async () => {
          setDeleting(null);
          notify(message("roleDeleted"));
          const remaining = await loadRoles();
          if (remaining.length === 0) setMobileDetail(false);
          onChanged?.();
        }}
      />
    </div>
  );
}
