import { notify } from "@/components/ui/feedback";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { modelChoices, type ModelCatalog } from "@/lib/model-catalog";
import { pagePath } from "@/lib/page-route";
import {
  providerModelIssue,
  regexIssue,
  type FaultCategory,
  type FaultRule,
  type MatchType,
  type ModelMapping,
  type ModelSwitchConfig,
  type ModelSwitchDecision,
  type ModelSwitchSkipReason,
  type ModelSwitchSource,
  type SameProviderMode,
  type TargetResolutionOrder,
} from "@shared/model-switch";
import type { ConnectionDto, ModelCandidate } from "@shared/dto/connection";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { useEffect, useId, useState } from "react";

const SAMPLES = {
  balance: "402 Grok Build usage balance exhausted (stopReason=error, model=viate/grok-4.7)",
  quota: "Third-party quota reached. Please switch to Gemini models.",
  rate: "429 devin quota is exhausted",
  miss: "401 unauthorized",
} as const;

const CATEGORY_KEY: Record<FaultCategory, MessageKey> = {
  rate_limit: "modelSwitchCategoryRate",
  balance_exhausted: "modelSwitchCategoryBalance",
  quota_exhausted: "modelSwitchCategoryQuota",
  overloaded: "modelSwitchCategoryOverloaded",
  account_disabled: "modelSwitchCategoryAccountDisabled",
  model_unavailable: "modelSwitchCategoryModelUnavailable",
  custom: "modelSwitchCategoryCustom",
};

const SKIP_KEY: Record<ModelSwitchSkipReason, MessageKey> = {
  disabled: "modelSwitchReasonDisabled",
  no_target: "modelSwitchReasonNoTarget",
  max_switches_reached: "modelSwitchReasonMax",
  all_targets_in_cooldown: "modelSwitchReasonCooldown",
};

const SOURCE_KEY: Record<ModelSwitchSource, MessageKey> = {
  stage_candidate: "modelSwitchSourceStage",
  mapping: "modelSwitchSourceMapping",
  global_fallback: "modelSwitchSourceGlobal",
};

type SwitchEvent = {
  id: string;
  createdAt: string;
  outcome: "switched" | "skipped" | "failed";
  taskId: string | null;
  stageName: string;
  fromProvider: string;
  toProvider: string | null;
  source: ModelSwitchSource | null;
  ruleName: string | null;
  reasonCode: string;
};

type Cooldown = { provider: string; failedAt: string; expiresAt: string; ruleId: string | null; reason: string };

export function ModelSwitch({ connections }: { connections: ConnectionDto[] }) {
  const t = useTranslator();
  const language = useLanguage();
  const listId = useId();
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<DisplayText | null>(null);
  const [config, setConfig] = useState<ModelSwitchConfig | null>(null);
  const [events, setEvents] = useState<SwitchEvent[]>([]);
  const [outcome, setOutcome] = useState("");
  const [cooldowns, setCooldowns] = useState<Cooldown[]>([]);
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [choices, setChoices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [templateId, setTemplateId] = useState("");
  const [stageId, setStageId] = useState("");
  const [useDraft, setUseDraft] = useState(true);
  const [errorTextValue, setErrorTextValue] = useState<string>(SAMPLES.balance);
  const [currentModel, setCurrentModel] = useState("omp/viate/grok-4.7");
  const [stageText, setStageText] = useState("omp/viate/grok-4.7\nomp/cursor/grok-4.7");
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [switchesUsed, setSwitchesUsed] = useState(0);
  const [decision, setDecision] = useState<ModelSwitchDecision | null>(null);

  useEffect(() => {
    let stop = false;
    void (async () => {
      try {
        const [configBody, cooldownBody, templateBody] = await Promise.all([
          api.request<{ config?: ModelSwitchConfig }>("/api/model-switch/config"),
          api.request<{ cooldowns?: Cooldown[] }>("/api/model-switch/cooldowns"),
          api.request<{ templates?: WorkflowTemplateDto[] }>("/api/templates"),
        ]);
        if (stop) return;
        if (!isSwitchConfig(configBody.config)) throw new Error("missing config");
        setConfig(configBody.config);
        setCooldowns(Array.isArray(cooldownBody.cooldowns) ? cooldownBody.cooldowns : []);
        setTemplates(Array.isArray(templateBody.templates) ? templateBody.templates : []);
        setPhase("ready");
        setError(null);
      } catch (err) {
        if (stop) return;
        setPhase("error");
        setError(errorText(err));
      }
    })();
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    let stop = false;
    const query = outcome ? `?outcome=${encodeURIComponent(outcome)}` : "";
    void api.request<{ events?: SwitchEvent[] }>(`/api/model-switch/events${query}`).then((body) => {
      if (!stop) setEvents(Array.isArray(body.events) ? body.events : []);
    }).catch((err: unknown) => {
      if (!stop) setError(errorText(err));
    });
    return () => { stop = true; };
  }, [outcome]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function update(patch: Partial<ModelSwitchConfig>) {
    setConfig((current) => current ? { ...current, ...patch } : current);
  }

  function move<T>(items: T[], index: number, direction: -1 | 1): T[] {
    const next = index + direction;
    if (next < 0 || next >= items.length) return items;
    const copy = items.slice();
    const [item] = copy.splice(index, 1);
    if (item === undefined) return items;
    copy.splice(next, 0, item);
    return copy;
  }

  const template = templates.find((item) => item.id === templateId) ?? null;

  return (
    <div className="page-wrap model-switch">
      <div className="page-head">
        <div>
          <h2>{t("autoModelSwitch")}</h2>
          <p>{t("modelSwitchIntro")}</p>
        </div>
      </div>
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {phase === "loading" ? <p className="empty">{t("modelSwitchLoading")}</p> : null}
      {config ? (
        <div className="stack">
          <section className="panel">
            <h3>{t("autoModelSwitch")}</h3>
            <div className="form-grid">
              <label className="choice"><input type="checkbox" checked={config.enabled} onChange={(event) => update({ enabled: event.target.checked })} />{t("modelSwitchEnabled")}</label>
              <Field label={t("modelSwitchOrder")}>
                <Select aria-label={t("modelSwitchOrder")} value={config.targetResolutionOrder} onChange={(event) => update({ targetResolutionOrder: event.target.value as TargetResolutionOrder })}>
                  <option value="mapping_first">{t("modelSwitchOrderMapping")}</option>
                  <option value="stage_first">{t("modelSwitchOrderStage")}</option>
                </Select>
              </Field>
              <Field label={t("modelSwitchSameProvider")}>
                <Select aria-label={t("modelSwitchSameProvider")} value={config.sameProviderMode} onChange={(event) => update({ sameProviderMode: event.target.value as SameProviderMode })}>
                  <option value="in_place_then_respawn">{t("modelSwitchInPlaceThenRespawn")}</option>
                  <option value="in_place_only">{t("modelSwitchInPlaceOnly")}</option>
                  <option value="respawn_only">{t("modelSwitchRespawnOnly")}</option>
                </Select>
              </Field>
              <Field label={t("modelSwitchMax")}>
                <input aria-label={t("modelSwitchMax")} type="number" min={1} max={20} value={config.maxSwitchesPerRun} onChange={(event) => {
                  const value = Number(event.target.value);
                  if (Number.isInteger(value)) update({ maxSwitchesPerRun: value });
                }} />
              </Field>
              <Field label={t("modelSwitchCooldownSeconds")} hint={t("modelSwitchCooldownHint")}>
                <input aria-label={t("modelSwitchCooldownSeconds")} type="number" min={0} max={86400} value={config.cooldownSeconds} onChange={(event) => {
                  const value = Number(event.target.value);
                  if (Number.isInteger(value)) update({ cooldownSeconds: value });
                }} />
              </Field>
              <div className="detail-actions">
                <Button type="button" disabled={busy} onClick={() => void run(async () => {
                  const saved = await api.request<{ config: ModelSwitchConfig }>("/api/model-switch/config", { method: "PUT", body: JSON.stringify(config) });
                  setConfig(saved.config);
                  setError(null);
                  notify(message("modelSwitchSaved"));
                })}>{t("modelSwitchSave")}</Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
                  const saved = await api.request<{ config: ModelSwitchConfig }>("/api/model-switch/config/reset-builtins", { method: "POST", body: JSON.stringify({ version: config.version }) });
                  setConfig(saved.config);
                  setError(null);
                  notify(message("modelSwitchSaved"));
                })}>{t("modelSwitchResetBuiltins")}</Button>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="pool-head"><h3>{t("modelSwitchRules")}</h3><Button type="button" variant="outline" onClick={() => update({ rules: [...config.rules, blankRule()] })}>{t("modelSwitchAddRule")}</Button></div>
            {config.rules.map((rule, index) => {
              const issue = rule.matchType === "regex" ? regexIssue(rule.pattern) : null;
              return (
                <div className="rule-card" key={rule.id || `new-${index}`}>
                  <h3>{rule.builtin ? `${t("modelSwitchBuiltin")} · ${t(CATEGORY_KEY[rule.category])}` : rule.name || t("modelSwitchAddRule")}</h3>
                  <label className="choice"><input type="checkbox" checked={rule.enabled} aria-label={`${t("modelSwitchEnabledRule")} ${rule.name || index + 1}`} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, enabled: event.target.checked }) })} />{t("modelSwitchEnabledRule")}</label>
                  {rule.builtin ? <p className="tiny break">{rule.pattern}</p> : (
                    <div className="form-grid">
                      <Field label={t("modelSwitchRuleName")}><input aria-label={t("modelSwitchRuleName")} value={rule.name} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, name: event.target.value }) })} /></Field>
                      <Field label={t("modelSwitchCategory")}>
                        <Select aria-label={t("modelSwitchCategory")} value={rule.category} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, category: event.target.value as FaultCategory }) })}>
                          {(Object.keys(CATEGORY_KEY) as FaultCategory[]).map((category) => <option key={category} value={category}>{t(CATEGORY_KEY[category])}</option>)}
                        </Select>
                      </Field>
                      <Field label={t("modelSwitchMatchType")}>
                        <Select aria-label={t("modelSwitchMatchType")} value={rule.matchType} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, matchType: event.target.value as MatchType }) })}>
                          <option value="keyword">{t("modelSwitchKeyword")}</option>
                          <option value="regex">{t("modelSwitchRegex")}</option>
                        </Select>
                      </Field>
                      <Field label={t("modelSwitchPattern")}><textarea aria-label={t("modelSwitchPattern")} value={rule.pattern} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, pattern: event.target.value }) })} /></Field>
                      <Field label={t("modelSwitchScope")} hint={t("modelSwitchScopeHint")}><input aria-label={t("modelSwitchScope")} value={rule.providerScope ?? ""} onChange={(event) => update({ rules: replace(config.rules, index, { ...rule, providerScope: event.target.value.trim() ? event.target.value : null }) })} /></Field>
                    </div>
                  )}
                  {issue ? <p className="note bad">{t(issue === "syntax" ? "modelSwitchRegexSyntax" : "modelSwitchRegexRedos")}</p> : null}
                  <div className="detail-actions">
                    <Button type="button" variant="ghost" disabled={index === 0} onClick={() => update({ rules: move(config.rules, index, -1) })}>{t("modelSwitchMoveUp")}</Button>
                    <Button type="button" variant="ghost" disabled={index === config.rules.length - 1} onClick={() => update({ rules: move(config.rules, index, 1) })}>{t("modelSwitchMoveDown")}</Button>
                    {rule.builtin ? null : <Button type="button" variant="quiet-danger" onClick={() => update({ rules: config.rules.filter((_, item) => item !== index) })}>{t("modelSwitchRemove")}</Button>}
                  </div>
                </div>
              );
            })}
          </section>

          <section className="panel">
            <div className="pool-head"><h3>{t("modelSwitchMappings")}</h3><Button type="button" variant="outline" onClick={() => update({ mappings: [...config.mappings, blankMapping()] })}>{t("modelSwitchAddMapping")}</Button></div>
            <Field label={t("modelSwitchCatalogHost")}>
              <Select aria-label={t("modelSwitchCatalogHost")} defaultValue="" onChange={(event) => {
                const connectionId = event.target.value;
                if (!connectionId) return;
                void run(async () => {
                  const payload = await api.request<{ providers?: ModelCatalog["providers"] }>(`/api/connections/${connectionId}/catalog`);
                  setChoices(modelChoices(payload.providers ? { providers: payload.providers.map((provider) => ({ ...provider, modes: provider.modes ?? [] })) } : null));
                });
              }}>
                <option value="">{t("modelSwitchCatalogHost")}</option>
                {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}</option>)}
              </Select>
            </Field>
            <datalist id={listId}>{choices.map((choice) => <option key={choice} value={choice} />)}</datalist>
            {config.mappings.map((mapping, index) => (
              <div className="rule-card" key={mapping.id || `mapping-${index}`}>
                <label className="choice"><input type="checkbox" checked={mapping.enabled} onChange={(event) => update({ mappings: replace(config.mappings, index, { ...mapping, enabled: event.target.checked }) })} />{t("modelSwitchEnabledRule")}</label>
                <Field label={t("modelSwitchSourcePattern")} hint={t("modelSwitchSourceHint")}>
                  <input aria-label={t("modelSwitchSourcePattern")} list={listId} value={mapping.sourcePattern} onChange={(event) => update({ mappings: replace(config.mappings, index, { ...mapping, sourcePattern: event.target.value }) })} />
                </Field>
                <CandidateFields listId={listId} label={t("modelSwitchTargets")} candidates={mapping.targets} onChange={(targets) => update({ mappings: replace(config.mappings, index, { ...mapping, targets }) })} />
                <div className="detail-actions">
                  <Button type="button" variant="ghost" disabled={index === 0} onClick={() => update({ mappings: move(config.mappings, index, -1) })}>{t("modelSwitchMoveUp")}</Button>
                  <Button type="button" variant="ghost" disabled={index === config.mappings.length - 1} onClick={() => update({ mappings: move(config.mappings, index, 1) })}>{t("modelSwitchMoveDown")}</Button>
                  <Button type="button" variant="quiet-danger" onClick={() => update({ mappings: config.mappings.filter((_, item) => item !== index) })}>{t("modelSwitchRemove")}</Button>
                </div>
              </div>
            ))}
          </section>

          <section className="panel">
            <div className="pool-head"><h3>{t("modelSwitchGlobalChain")}</h3><Button type="button" variant="outline" onClick={() => update({ globalFallbackChain: [...config.globalFallbackChain, blankCandidate()] })}>{t("modelSwitchAddGlobal")}</Button></div>
            <CandidateFields listId={listId} label={t("modelSwitchGlobalChain")} candidates={config.globalFallbackChain} onChange={(globalFallbackChain) => update({ globalFallbackChain })} allowEmpty />
          </section>

          <section className="panel">
            <h3>{t("modelSwitchCooldowns")}</h3>
            {cooldowns.length === 0 ? <p className="empty">{t("modelSwitchNoCooldowns")}</p> : (
              <ul>
                {cooldowns.map((row) => (
                  <li key={row.provider} className="break">{row.provider} · {formatWhen(row.expiresAt, language)} <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                    await api.request(`/api/model-switch/cooldowns?provider=${encodeURIComponent(row.provider)}`, { method: "DELETE" });
                    setCooldowns((current) => current.filter((item) => item.provider !== row.provider));
                  })}>{t("modelSwitchClearOne")}</Button></li>
                ))}
              </ul>
            )}
            <Button type="button" variant="outline" disabled={busy || cooldowns.length === 0} onClick={() => void run(async () => {
              await api.request("/api/model-switch/cooldowns", { method: "DELETE" });
              setCooldowns([]);
            })}>{t("modelSwitchClearAll")}</Button>
          </section>

          <section className="panel">
            <h3>{t("modelSwitchSandbox")}</h3>
            <div className="detail-actions">
              <Button type="button" variant="outline" onClick={() => setErrorTextValue(SAMPLES.balance)}>{t("modelSwitchSample402")}</Button>
              <Button type="button" variant="outline" onClick={() => setErrorTextValue(SAMPLES.quota)}>{t("modelSwitchSampleQuota")}</Button>
              <Button type="button" variant="outline" onClick={() => setErrorTextValue(SAMPLES.rate)}>{t("modelSwitchSample429")}</Button>
              <Button type="button" variant="outline" onClick={() => setErrorTextValue(SAMPLES.miss)}>{t("modelSwitchSampleMiss")}</Button>
            </div>
            <div className="form-grid">
              <Field label={t("modelSwitchErrorText")}><textarea aria-label={t("modelSwitchErrorText")} value={errorTextValue} onChange={(event) => setErrorTextValue(event.target.value)} /></Field>
              <Field label={t("modelSwitchCurrentModel")}><input aria-label={t("modelSwitchCurrentModel")} list={listId} value={currentModel} onChange={(event) => setCurrentModel(event.target.value)} /></Field>
              <Field label={t("modelSwitchStageCandidates")}><textarea aria-label={t("modelSwitchStageCandidates")} value={stageText} onChange={(event) => setStageText(event.target.value)} /></Field>
              <Field label={t("modelSwitchCandidateIndex")}><input aria-label={t("modelSwitchCandidateIndex")} type="number" min={0} value={candidateIndex} onChange={(event) => setCandidateIndex(Number(event.target.value) || 0)} /></Field>
              <Field label={t("modelSwitchSwitchesUsed")}><input aria-label={t("modelSwitchSwitchesUsed")} type="number" min={0} value={switchesUsed} onChange={(event) => setSwitchesUsed(Number(event.target.value) || 0)} /></Field>
              <Field label={t("modelSwitchTemplate")}>
                <Select aria-label={t("modelSwitchTemplate")} value={templateId} onChange={(event) => { setTemplateId(event.target.value); setStageId(""); }}>
                  <option value="">{t("modelSwitchTemplate")}</option>
                  {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </Select>
              </Field>
              <Field label={t("modelSwitchStage")}>
                <Select aria-label={t("modelSwitchStage")} value={stageId} onChange={(event) => setStageId(event.target.value)}>
                  <option value="">{t("modelSwitchStage")}</option>
                  {(template?.stages ?? []).map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
                </Select>
              </Field>
              <Button type="button" variant="outline" onClick={() => {
                const stage = template?.stages.find((item) => item.id === stageId);
                if (!stage) return;
                const providers = stage.modelCandidates.map((item) => item.provider).filter(Boolean);
                if (providers[0]) setCurrentModel(providers[0]);
                setStageText(providers.join("\n"));
                setCandidateIndex(0);
              }}>{t("modelSwitchLoadTemplate")}</Button>
              <label className="choice"><input type="checkbox" checked={useDraft} onChange={(event) => setUseDraft(event.target.checked)} />{t("modelSwitchUseDraft")}</label>
              <Button type="button" disabled={busy || !config} onClick={() => void run(async () => {
                const body: Record<string, unknown> = {
                  errorText: errorTextValue,
                  provider: currentModel,
                  stageCandidates: stageText.split("\n").map((line) => line.trim()).filter(Boolean).map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
                  candidateIndex,
                  switchesUsed,
                };
                if (useDraft) body.draft = config;
                const result = await api.request<{ decision: ModelSwitchDecision }>("/api/model-switch/test", { method: "POST", body: JSON.stringify(body) });
                setDecision(result.decision);
                setError(null);
              })}>{t("modelSwitchRunTest")}</Button>
            </div>
            {decision ? <p className="note" data-outcome={decision.action}>{decisionText(decision, t)}</p> : null}
          </section>

          <section className="panel">
            <h3>{t("modelSwitchEvents")}</h3>
            <Field label={t("modelSwitchOutcome")}>
              <Select aria-label={t("modelSwitchOutcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
                <option value="">{t("modelSwitchAllOutcomes")}</option>
                <option value="switched">{t("modelSwitchSwitched")}</option>
                <option value="skipped">{t("modelSwitchSkipped")}</option>
                <option value="failed">{t("modelSwitchFailed")}</option>
              </Select>
            </Field>
            {events.length === 0 ? <p className="empty">{t("modelSwitchNoEvents")}</p> : (
              <ul>
                {events.map((item) => (
                  <li key={item.id} className="break">
                    {t(item.outcome === "switched" ? "modelSwitchSwitched" : item.outcome === "skipped" ? "modelSwitchSkipped" : "modelSwitchFailed")}
                    {item.ruleName ? ` · ${t("modelSwitchRule")} ${item.ruleName}` : ""}
                    {item.source ? ` · ${t(SOURCE_KEY[item.source])}` : ""}
                    {` · ${item.fromProvider}${item.toProvider ? ` → ${item.toProvider}` : ""}`}
                    {item.taskId ? <> · <a href={pagePath("board", item.taskId)}>{t("modelSwitchOpenTask")}</a></> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}

function CandidateFields({ listId, label, candidates, onChange, allowEmpty = false }: {
  listId: string;
  label: string;
  candidates: ModelCandidate[];
  onChange: (candidates: ModelCandidate[]) => void;
  allowEmpty?: boolean;
}) {
  const t = useTranslator();
  return (
    <div className="stack">
      {candidates.map((candidate, index) => (
        <div className="form-grid" key={`${candidate.provider}-${index}`}>
          <Field label={label}>
            <input aria-label={t("modelSwitchModel")} list={listId} value={candidate.provider} onChange={(event) => onChange(replace(candidates, index, { ...candidate, provider: event.target.value }))} />
          </Field>
          {providerModelIssue(candidate.provider) ? <p className="note bad">{t("modelSwitchProviderFormat")}</p> : null}
          <Button type="button" variant="ghost" disabled={!allowEmpty && candidates.length === 1} onClick={() => onChange(candidates.filter((_, item) => item !== index))}>{t("modelSwitchRemove")}</Button>
        </div>
      ))}
      <Button type="button" variant="outline" onClick={() => onChange([...candidates, blankCandidate()])}>{t("modelSwitchAddTarget")}</Button>
    </div>
  );
}

function decisionText(decision: ModelSwitchDecision, t: (key: MessageKey, ...values: unknown[]) => string): string {
  if (decision.action === "ignore") return t("modelSwitchDecisionIgnore");
  if (decision.action === "skip") return t("modelSwitchDecisionSkip", t(SKIP_KEY[decision.reason]));
  const mode = decision.mode === "in_place" ? "modelSwitchModeInPlace" : decision.mode === "continue" ? "modelSwitchModeContinue" : "modelSwitchModeRespawn";
  const text = t("modelSwitchDecisionSwitch", decision.target.provider, t(SOURCE_KEY[decision.source]), t(mode));
  return decision.prerequisite === "native_provider_switch" ? `${text} ${t("modelSwitchContinuePrerequisite")}` : text;
}

function isSwitchConfig(value: ModelSwitchConfig | undefined): value is ModelSwitchConfig {
  return Boolean(value && Array.isArray(value.rules) && Array.isArray(value.mappings) && Array.isArray(value.globalFallbackChain));
}

function blankRule(): FaultRule {
  return { id: "", name: "", category: "custom", enabled: true, builtin: false, matchType: "keyword", pattern: "", providerScope: null };
}

function blankMapping(): ModelMapping {
  return { id: "", enabled: true, sourcePattern: "", targets: [blankCandidate()] };
}

function blankCandidate(): ModelCandidate {
  return { provider: "", modeId: null, thinkingOptionId: null };
}

function replace<T>(items: T[], index: number, value: T): T[] {
  return items.map((item, itemIndex) => itemIndex === index ? value : item);
}
