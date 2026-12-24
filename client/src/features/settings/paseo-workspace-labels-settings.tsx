import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { TaskTypeDto } from "@shared/dto/task";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { taskPriorityLabel, taskTypeLabel, workflowLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import {
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  MAX_PASEO_WORKSPACE_LABEL_RULES,
  PASEO_WORKSPACE_LABEL_COLORS,
  PASEO_WORKSPACE_LABEL_PRIORITY_VALUES,
  PASEO_WORKSPACE_LABEL_WORKFLOW_STATES,
  isPaseoWorkspaceLabelColor,
  isPaseoWorkspaceLabelPriority,
  isPaseoWorkspaceLabelSettings,
  isPaseoWorkspaceLabelWorkflowState,
  normalizeWorkspaceLabelName,
  workspaceLabelKey,
  workspaceLabelTriggerKey,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelSettings,
  type PaseoWorkspaceLabelTrigger,
} from "@/lib/paseo-workspace-labels-settings";
import {
  areSettingsEqual,
  bilingualRuleMessage,
  cloneDraftRules,
  COLOR_MESSAGE_KEY,
  labelNameErrorKey,
  sanitizeDraftOnDisable,
  suggestForTrigger,
  triggerTitleText,
  validateDraftRules,
  type AddConditionKind,
  type AddErrorTarget,
  type DraftRule,
} from "./paseo-workspace-labels-helpers";

export function PaseoWorkspaceLabelsSettingsSection({
  onExpired,
  taskTypesVersion = 0,
}: {
  onExpired: () => void;
  taskTypesVersion?: number;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionId = useId();
  const enabledId = useId();
  const enabledHintId = useId();
  const errorId = useId();
  const addKindId = useId();
  const addValueId = useId();
  const addNameId = useId();
  const addColorId = useId();
  const addErrorId = useId();
  const op = usePending();
  const draftSeq = useRef(0);

  const [config, setConfig] = useState<PaseoWorkspaceLabelSettings | null>(null);
  const [taskTypes, setTaskTypes] = useState<TaskTypeDto[]>([]);
  const [enabled, setEnabled] = useState(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.enabled);
  const [rules, setRules] = useState<DraftRule[]>(() => cloneDraftRules(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.rules));
  const [loadError, setLoadError] = useState<DisplayText | null>(null);
  const [formError, setFormError] = useState<DisplayText | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, DisplayText>>({});

  const [addOpen, setAddOpen] = useState(false);
  const [addKind, setAddKind] = useState<AddConditionKind>("task_type");
  const [addValue, setAddValue] = useState("");
  const [addName, setAddName] = useState("");
  const [addColor, setAddColor] = useState<PaseoWorkspaceLabelColor>("violet");
  const [addError, setAddError] = useState<DisplayText | null>(null);
  const [addErrorTarget, setAddErrorTarget] = useState<AddErrorTarget>(null);

  const taskTypeById = useMemo(() => new Map(taskTypes.map((item) => [item.id, item])), [taskTypes]);
  const enabledTaskTypes = useMemo(() => taskTypes.filter((item) => item.enabled), [taskTypes]);
  const usedTriggerKeys = useMemo(() => new Set(rules.map((rule) => workspaceLabelTriggerKey(rule.trigger))), [rules]);

  const applyConfig = useCallback((next: PaseoWorkspaceLabelSettings) => {
    setConfig(next);
    setEnabled(next.enabled);
    setRules(cloneDraftRules(next.rules));
    setRowErrors({});
  }, []);

  const fetchSettings = useCallback(async (signal?: { stop: boolean }) => {
    try {
      const next = await api.request<unknown>("/api/settings/paseo-workspace-labels");
      if (signal?.stop) return;
      if (!isPaseoWorkspaceLabelSettings(next)) {
        setLoadError(message("requestFailed"));
        return;
      }
      applyConfig(next);
      setLoadError(null);
    } catch (err: unknown) {
      if (signal?.stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setLoadError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    }
  }, [applyConfig, onExpired]);

  useEffect(() => {
    const signal = { stop: false };
    void fetchSettings(signal);
    return () => { signal.stop = true; };
  }, [fetchSettings]);

  useEffect(() => {
    let stop = false;
    api.request<{ taskTypes?: TaskTypeDto[] }>("/api/task-types").then((res) => {
      if (stop) return;
      if (Array.isArray(res?.taskTypes)) setTaskTypes(res.taskTypes);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) onExpired();
    });
    return () => { stop = true; };
  }, [onExpired, taskTypesVersion]);

  const targetOptions = useMemo(() => {
    if (addKind === "task_type") {
      return enabledTaskTypes.map((item) => ({
        value: item.id,
        label: taskTypeLabel(item, language),
        used: usedTriggerKeys.has(`task_type:${item.id}`),
      }));
    }
    if (addKind === "priority") {
      return PASEO_WORKSPACE_LABEL_PRIORITY_VALUES.map((priority) => ({
        value: priority,
        label: taskPriorityLabel(priority, language),
        used: usedTriggerKeys.has(`priority:${priority}`),
      }));
    }
    return PASEO_WORKSPACE_LABEL_WORKFLOW_STATES.map((state) => ({
      value: state,
      label: workflowLabel(state, language),
      used: usedTriggerKeys.has(`workflow_state:${state}`),
    }));
  }, [addKind, enabledTaskTypes, language, usedTriggerKeys]);

  const availableTargetOptions = useMemo(() => targetOptions.filter((option) => !option.used), [targetOptions]);

  useEffect(() => {
    if (availableTargetOptions.length === 0) {
      setAddValue("");
      setAddName("");
      return;
    }
    if (!targetOptions.some((option) => option.value === addValue)) {
      const nextValue = availableTargetOptions[0]!.value;
      const suggestion = suggestForTrigger(addKind, nextValue, taskTypeById);
      setAddValue(nextValue);
      setAddName(suggestion.labelName);
      setAddColor(suggestion.labelColor);
    }
  }, [addKind, addValue, availableTargetOptions, targetOptions, taskTypeById]);

  function clearErrors() {
    if (formError) setFormError(null);
    if (Object.keys(rowErrors).length > 0) setRowErrors({});
  }

  function updateRule(ruleId: string, patch: Partial<Pick<DraftRule, "labelName" | "labelColor" | "enabled">>) {
    setRules((current) => current.map((rule) => (rule.id === ruleId ? { ...rule, ...patch } : rule)));
    setFormError(null);
    setRowErrors((current) => {
      if (!current[ruleId] && patch.labelName === undefined) return current;
      if (patch.labelName !== undefined) return {};
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
  }

  function removeRule(ruleId: string) {
    setRules((current) => current.filter((rule) => rule.id !== ruleId || rule.builtin));
    clearErrors();
    setAddError(null);
    setAddErrorTarget(null);
  }

  function discardDraft() {
    if (!config) return;
    applyConfig(config);
    setFormError(null);
    setAddError(null);
    setAddErrorTarget(null);
  }

  function selectAddKind(nextKind: AddConditionKind) {
    setAddKind(nextKind);
    setAddError(null);
    setAddErrorTarget(null);
    const nextOptions = nextKind === "task_type"
      ? enabledTaskTypes.map((item) => ({ value: item.id, used: usedTriggerKeys.has(`task_type:${item.id}`) }))
      : nextKind === "priority"
        ? PASEO_WORKSPACE_LABEL_PRIORITY_VALUES.map((priority) => ({ value: priority, used: usedTriggerKeys.has(`priority:${priority}`) }))
        : PASEO_WORKSPACE_LABEL_WORKFLOW_STATES.map((state) => ({ value: state, used: usedTriggerKeys.has(`workflow_state:${state}`) }));
    const firstAvailable = nextOptions.find((option) => !option.used);
    if (!firstAvailable) {
      setAddValue("");
      setAddName("");
      return;
    }
    const suggestion = suggestForTrigger(nextKind, firstAvailable.value, taskTypeById);
    setAddValue(firstAvailable.value);
    setAddName(suggestion.labelName);
    setAddColor(suggestion.labelColor);
  }

  function selectAddValue(nextValue: string) {
    setAddValue(nextValue);
    setAddError(null);
    setAddErrorTarget(null);
    const suggestion = suggestForTrigger(addKind, nextValue, taskTypeById);
    setAddName(suggestion.labelName);
    setAddColor(suggestion.labelColor);
  }

  function addDraftRule() {
    if (rules.length >= MAX_PASEO_WORKSPACE_LABEL_RULES || !addValue) return;

    let trigger: PaseoWorkspaceLabelTrigger | null = null;
    if (addKind === "task_type") {
      if (enabledTaskTypes.some((item) => item.id === addValue)) trigger = { kind: "task_type", taskTypeId: addValue };
    } else if (addKind === "priority" && isPaseoWorkspaceLabelPriority(addValue)) {
      trigger = { kind: "priority", priority: addValue };
    } else if (addKind === "workflow_state" && isPaseoWorkspaceLabelWorkflowState(addValue)) {
      trigger = { kind: "workflow_state", workflowState: addValue };
    }
    if (!trigger) return;

    const triggerKey = workspaceLabelTriggerKey(trigger);
    if (usedTriggerKeys.has(triggerKey)) {
      setAddError(bilingualRuleMessage("paseoWorkspaceLabelsTriggerDuplicate", trigger, taskTypeById));
      setAddErrorTarget("value");
      return;
    }

    const nameIssue = labelNameErrorKey(addName);
    if (nameIssue) {
      setAddError(message(nameIssue));
      setAddErrorTarget("name");
      return;
    }
    const normalizedName = normalizeWorkspaceLabelName(addName);
    const desiredKey = workspaceLabelKey(normalizedName);
    const duplicate = rules.find((rule) => workspaceLabelKey(rule.labelName) === desiredKey);
    if (duplicate) {
      setAddError(bilingualRuleMessage("paseoWorkspaceLabelsNameDuplicate", duplicate.trigger, taskTypeById));
      setAddErrorTarget("name");
      return;
    }

    draftSeq.current += 1;
    const nextRule: DraftRule = {
      id: `draft_${draftSeq.current}`,
      builtin: false,
      enabled: true,
      labelName: normalizedName,
      labelColor: addColor,
      trigger,
      isNew: true,
    };
    const nextRules = [...rules, nextRule];
    setRules(nextRules);
    setAddError(null);
    setAddErrorTarget(null);
    clearErrors();

    const nextUsed = new Set([...usedTriggerKeys, triggerKey]);
    const nextAvailable = targetOptions.find((option) => !nextUsed.has(`${addKind}:${option.value}`));
    if (nextAvailable) {
      const suggestion = suggestForTrigger(addKind, nextAvailable.value, taskTypeById);
      setAddValue(nextAvailable.value);
      setAddName(suggestion.labelName);
      setAddColor(suggestion.labelColor);
    } else {
      setAddValue("");
      setAddName("");
    }
    if (nextRules.length >= MAX_PASEO_WORKSPACE_LABEL_RULES) setAddOpen(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config) return;

    const draftToSave = enabled ? rules : sanitizeDraftOnDisable(rules, config);
    if (!enabled && draftToSave !== rules) setRules(draftToSave);

    const validationErrors = validateDraftRules(draftToSave, taskTypeById);
    if (Object.keys(validationErrors).length > 0) {
      setRowErrors(validationErrors);
      setFormError(null);
      return;
    }

    if (!op.begin()) return;
    clearErrors();
    try {
      const payloadRules = draftToSave.map((rule) => ({
        ...(rule.isNew ? {} : { id: rule.id }),
        builtin: rule.builtin,
        enabled: rule.enabled,
        labelName: normalizeWorkspaceLabelName(rule.labelName),
        labelColor: rule.labelColor,
        trigger: rule.trigger,
      }));
      const saved = await api.request<unknown>("/api/settings/paseo-workspace-labels", {
        method: "PATCH",
        body: JSON.stringify({ enabled, rules: payloadRules, version: config.version }),
      });
      if (!isPaseoWorkspaceLabelSettings(saved)) {
        setFormError(message("requestFailed"));
        return;
      }
      applyConfig(saved);
      notify(message("paseoWorkspaceLabelsSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setFormError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try {
          const refreshed = await api.request<unknown>("/api/settings/paseo-workspace-labels");
          if (isPaseoWorkspaceLabelSettings(refreshed)) applyConfig(refreshed);
        } catch (reloadErr) {
          if (reloadErr instanceof ApiError && reloadErr.status === 401) onExpired();
        }
      }
    } finally {
      op.end();
    }
  }

  const controlsDisabled = !config || op.pending;
  const subControlsDisabled = controlsDisabled || !enabled;
  const atLimit = rules.length >= MAX_PASEO_WORKSPACE_LABEL_RULES;
  const addDisabled = subControlsDisabled || atLimit;
  const noAvailableTargets = availableTargetOptions.length === 0;
  const enabledRuleCount = rules.filter((rule) => rule.enabled).length;
  const dirty = !areSettingsEqual(config, enabled, rules);
  const topError = loadError ?? formError;
  const addMeta = !enabled
    ? t("paseoWorkspaceLabelsAddMetaDisabled", rules.length, MAX_PASEO_WORKSPACE_LABEL_RULES)
    : atLimit
      ? t("paseoWorkspaceLabelsAddMetaLimit", rules.length, MAX_PASEO_WORKSPACE_LABEL_RULES)
      : t("paseoWorkspaceLabelsAddMetaCount", rules.length, MAX_PASEO_WORKSPACE_LABEL_RULES);

  return (
    <section className="settings-section" id="settings-paseo-workspace-labels" aria-labelledby={sectionId}>
      <header className="settings-section-head">
        <h3 id={sectionId}>{t("paseoWorkspaceLabelsSection")}</h3>
        <p>{t("paseoWorkspaceLabelsSectionLead")}</p>
      </header>
      <div className="settings-panel settings-labels-panel">
        <form onSubmit={(event) => { void save(event); }}>
          <div className="settings-row settings-labels-head-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={enabledId}>{t("paseoWorkspaceLabelsEnabled")}</label>
              <span id={enabledHintId} className="field-hint settings-labels-summary-hint">
                {enabled
                  ? t("paseoWorkspaceLabelsEnabledHint", enabledRuleCount, rules.length, MAX_PASEO_WORKSPACE_LABEL_RULES)
                  : t("paseoWorkspaceLabelsDisabledNotice")}
                {dirty ? <span className="settings-labels-dirty-tag"> · {t("paseoWorkspaceLabelsUnsavedInline")}</span> : null}
              </span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Select
                  id={enabledId}
                  name="paseoWorkspaceLabelsEnabled"
                  value={enabled ? "on" : "off"}
                  disabled={controlsDisabled}
                  aria-describedby={enabledHintId}
                  onChange={(event) => {
                    const nextEnabled = event.target.value === "on";
                    setEnabled(nextEnabled);
                    if (!nextEnabled && config) {
                      setRules((current) => sanitizeDraftOnDisable(current, config));
                      setAddOpen(false);
                    }
                    clearErrors();
                  }}
                >
                  <option value="on">{t("paseoWorkspaceLabelsOn")}</option>
                  <option value="off">{t("paseoWorkspaceLabelsOff")}</option>
                </Select>
                <Button type="submit" className="settings-save" disabled={controlsDisabled} aria-busy={op.pending || undefined}>
                  {op.pending ? t("saving") : t("save")}
                </Button>
              </div>
            </div>
          </div>

          {topError ? (
            <div className="settings-labels-error">
              <span id={errorId} className="field-error" role="alert">{display(topError, language)}</span>
              {loadError && !config ? (
                <Button type="button" variant="outline" size="sm" onClick={() => { void fetchSettings(); }}>
                  {t("retry")}
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="settings-labels-table-head" aria-hidden="true">
            <span>{t("paseoWorkspaceLabelsColTrigger")}</span>
            <span>{t("paseoWorkspaceLabelsColName")}</span>
            <span>{t("paseoWorkspaceLabelsColColor")}</span>
            <span>{t("paseoWorkspaceLabelsColActions")}</span>
          </div>

          <ul className="settings-labels-list">
            {rules.map((rule) => {
              const title = triggerTitleText(rule.trigger, language, taskTypeById);
              const taskType = rule.trigger.kind === "task_type" ? taskTypeById.get(rule.trigger.taskTypeId) : undefined;
              const isDisabledTaskType = Boolean(taskType && !taskType.enabled);
              const subText = rule.trigger.kind === "source"
                ? t("paseoWorkspaceLabelsTriggerSourceSub")
                : rule.trigger.kind === "inbox_attention"
                  ? t("paseoWorkspaceLabelsTriggerAttentionSub")
                  : isDisabledTaskType
                    ? t("paseoWorkspaceLabelsTriggerTaskTypeDisabledSub")
                    : null;
              const rowError = rowErrors[rule.id] ?? null;
              const rowNameId = `${sectionId}-name-${rule.id}`;
              const rowColorId = `${sectionId}-color-${rule.id}`;
              const rowErrorId = `${sectionId}-err-${rule.id}`;

              return (
                <li
                  key={rule.id}
                  className="settings-label-rule-row"
                  data-rule-id={rule.id}
                  data-rule-enabled={rule.enabled ? "true" : "false"}
                  data-master-enabled={enabled ? "true" : "false"}
                >
                  <div className="settings-label-rule-trigger">
                    <div className="settings-label-rule-title-line">
                      <span className="settings-label-rule-title">{title}</span>
                      {isDisabledTaskType ? <Badge tone="neutral">{t("taskTypesDisabledBadge")}</Badge> : null}
                    </div>
                    {subText ? <span className="settings-label-rule-sub">{subText}</span> : null}
                  </div>

                  <div className="settings-label-rule-name">
                    <label className="settings-label-field-caption" htmlFor={rowNameId}>
                      {t("paseoWorkspaceLabelsColName")}
                    </label>
                    <input
                      id={rowNameId}
                      name={`paseoWorkspaceLabelRuleName-${rule.id}`}
                      value={rule.labelName}
                      disabled={subControlsDisabled}
                      maxLength={80}
                      aria-invalid={rowError ? true : undefined}
                      aria-describedby={rowError ? rowErrorId : undefined}
                      onChange={(event) => updateRule(rule.id, { labelName: event.target.value })}
                    />
                  </div>

                  <div className="settings-label-rule-color">
                    <label className="settings-label-field-caption" htmlFor={rowColorId}>
                      {t("paseoWorkspaceLabelsColColor")}
                    </label>
                    <Select
                      id={rowColorId}
                      name={`paseoWorkspaceLabelRuleColor-${rule.id}`}
                      value={rule.labelColor}
                      disabled={subControlsDisabled}
                      onChange={(event) => {
                        if (isPaseoWorkspaceLabelColor(event.target.value)) {
                          updateRule(rule.id, { labelColor: event.target.value });
                        }
                      }}
                    >
                      {PASEO_WORKSPACE_LABEL_COLORS.map((color) => (
                        <option key={color} value={color}>{t(COLOR_MESSAGE_KEY[color])}</option>
                      ))}
                    </Select>
                  </div>

                  <div className="settings-label-rule-actions">
                    <label className="settings-label-rule-toggle">
                      <input
                        type="checkbox"
                        name={`paseoWorkspaceLabelRuleEnabled-${rule.id}`}
                        checked={rule.enabled}
                        disabled={subControlsDisabled}
                        aria-label={t("paseoWorkspaceLabelsRuleToggleAria", title)}
                        onChange={(event) => updateRule(rule.id, { enabled: event.target.checked })}
                      />
                      <span>{t("paseoWorkspaceLabelsRuleEnabled")}</span>
                    </label>
                    {rule.builtin ? (
                      <span className="settings-label-builtin-tag">{t("paseoWorkspaceLabelsBuiltinTag")}</span>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={subControlsDisabled}
                        aria-label={t("paseoWorkspaceLabelsRemoveRuleAria", title)}
                        onClick={() => removeRule(rule.id)}
                      >
                        {t("paseoWorkspaceLabelsRemove")}
                      </Button>
                    )}
                  </div>

                  {rowError ? (
                    <span id={rowErrorId} className="field-error settings-label-rule-error" role="alert">
                      {display(rowError, language)}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <div
            className="settings-labels-add"
            data-disabled={addDisabled ? "true" : "false"}
            aria-disabled={addDisabled || undefined}
          >
            <Disclosure
              summary={t("paseoWorkspaceLabelsAddRule")}
              meta={addMeta}
              open={addOpen && !addDisabled}
              onOpenChange={(next) => {
                if (!addDisabled) setAddOpen(next);
              }}
            >
              <div className="settings-labels-add-body">
                <div className="settings-labels-grid">
                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={addKindId}>{t("paseoWorkspaceLabelsAddKind")}</label>
                    <Select
                      id={addKindId}
                      name="paseoWorkspaceLabelAddKind"
                      value={addKind}
                      disabled={addDisabled}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (value === "task_type" || value === "priority" || value === "workflow_state") {
                          selectAddKind(value);
                        }
                      }}
                    >
                      <option value="task_type">{t("paseoWorkspaceLabelsAddKindTaskType")}</option>
                      <option value="priority">{t("paseoWorkspaceLabelsAddKindPriority")}</option>
                      <option value="workflow_state">{t("paseoWorkspaceLabelsAddKindWorkflowState")}</option>
                    </Select>
                  </div>

                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={addValueId}>{t("paseoWorkspaceLabelsAddValue")}</label>
                    <Select
                      id={addValueId}
                      name="paseoWorkspaceLabelAddValue"
                      value={addValue}
                      disabled={addDisabled || noAvailableTargets}
                      aria-invalid={addError && addErrorTarget === "value" ? true : undefined}
                      aria-describedby={addError && addErrorTarget === "value" ? addErrorId : undefined}
                      onChange={(event) => selectAddValue(event.target.value)}
                    >
                      {noAvailableTargets ? (
                        <option value="">
                          {addKind === "task_type"
                            ? t("paseoWorkspaceLabelsAddNoTaskTypes")
                            : addKind === "priority"
                              ? t("paseoWorkspaceLabelsAddNoPriorities")
                              : t("paseoWorkspaceLabelsAddNoWorkflowStates")}
                        </option>
                      ) : (
                        targetOptions.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))
                      )}
                    </Select>
                  </div>

                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={addNameId}>{t("paseoWorkspaceLabelsAddName")}</label>
                    <input
                      id={addNameId}
                      name="paseoWorkspaceLabelAddName"
                      value={addName}
                      placeholder={t("paseoWorkspaceLabelsAddNamePlaceholder")}
                      disabled={addDisabled || noAvailableTargets}
                      maxLength={80}
                      aria-invalid={addError && addErrorTarget === "name" ? true : undefined}
                      aria-describedby={addError && addErrorTarget === "name" ? addErrorId : undefined}
                      onChange={(event) => {
                        setAddName(event.target.value);
                        if (addError) {
                          setAddError(null);
                          setAddErrorTarget(null);
                        }
                      }}
                    />
                  </div>

                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={addColorId}>{t("paseoWorkspaceLabelsAddColor")}</label>
                    <Select
                      id={addColorId}
                      name="paseoWorkspaceLabelAddColor"
                      value={addColor}
                      disabled={addDisabled || noAvailableTargets}
                      onChange={(event) => {
                        if (isPaseoWorkspaceLabelColor(event.target.value)) setAddColor(event.target.value);
                      }}
                    >
                      {PASEO_WORKSPACE_LABEL_COLORS.map((color) => (
                        <option key={color} value={color}>{t(COLOR_MESSAGE_KEY[color])}</option>
                      ))}
                    </Select>
                  </div>
                </div>

                {addError ? (
                  <span id={addErrorId} className="field-error" role="alert">
                    {display(addError, language)}
                  </span>
                ) : null}

                <div className="settings-labels-add-foot">
                  <span className="field-hint">
                    {noAvailableTargets
                      ? (addKind === "task_type"
                          ? t("paseoWorkspaceLabelsAddEmptyTaskTypesHint")
                          : t("paseoWorkspaceLabelsAddEmptyKindHint"))
                      : t("paseoWorkspaceLabelsAddHint")}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={addDisabled || noAvailableTargets || !addValue}
                    onClick={addDraftRule}
                  >
                    {t("paseoWorkspaceLabelsAddRuleSubmit")}
                  </Button>
                </div>
              </div>
            </Disclosure>
          </div>

          {dirty && config ? (
            <div className="settings-labels-unsaved-bar">
              <span className="settings-labels-unsaved-text">{t("paseoWorkspaceLabelsUnsavedBar")}</span>
              <div className="settings-labels-unsaved-actions">
                <Button type="button" variant="outline" size="sm" disabled={controlsDisabled} onClick={discardDraft}>
                  {t("paseoWorkspaceLabelsDiscard")}
                </Button>
                <Button type="submit" size="sm" disabled={controlsDisabled} aria-busy={op.pending || undefined}>
                  {op.pending ? t("saving") : t("save")}
                </Button>
              </div>
            </div>
          ) : null}
        </form>
      </div>
    </section>
  );
}
