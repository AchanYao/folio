import type { ModelCandidate } from "./dto/connection.js";

export const MODEL_SWITCH_SETTING_KEY = "model_switch.config.v1";
export const MODEL_SWITCH_EVENT_LIMIT = 500;
export const ACCOUNT_DISABLED_COOLDOWN_SECONDS = 1800;

const FAULT_CATEGORIES = ["rate_limit", "balance_exhausted", "quota_exhausted", "overloaded", "account_disabled", "model_unavailable", "custom"] as const;
export type FaultCategory = (typeof FAULT_CATEGORIES)[number];
const MATCH_TYPES = ["keyword", "regex"] as const;
export type MatchType = (typeof MATCH_TYPES)[number];
const TARGET_ORDERS = ["mapping_first", "stage_first"] as const;
export type TargetResolutionOrder = (typeof TARGET_ORDERS)[number];
const SAME_PROVIDER_MODES = ["in_place_then_respawn", "in_place_only", "respawn_only"] as const;
export type SameProviderMode = (typeof SAME_PROVIDER_MODES)[number];
const SWITCH_SOURCES = ["stage_candidate", "mapping", "global_fallback"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source
export type ModelSwitchSource = (typeof SWITCH_SOURCES)[number];
const SKIP_REASONS = ["disabled", "no_target", "max_switches_reached", "all_targets_in_cooldown"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source
export type ModelSwitchSkipReason = (typeof SKIP_REASONS)[number];

export type FaultRule = {
  id: string;
  name: string;
  category: FaultCategory;
  enabled: boolean;
  builtin: boolean;
  matchType: MatchType;
  pattern: string;
  providerScope: string | null;
};

export type ModelMapping = {
  id: string;
  enabled: boolean;
  sourcePattern: string;
  targets: ModelCandidate[];
};

export type ModelSwitchConfig = {
  version: number;
  updatedAt: string | null;
  enabled: boolean;
  targetResolutionOrder: TargetResolutionOrder;
  sameProviderMode: SameProviderMode;
  maxSwitchesPerRun: number;
  cooldownSeconds: number;
  rules: FaultRule[];
  mappings: ModelMapping[];
  globalFallbackChain: ModelCandidate[];
};

export type RuleMatch = {
  ruleId: string;
  ruleName: string;
  category: FaultCategory;
  excerpt: string;
};

type SkippedCandidate = {
  provider: string;
  source: ModelSwitchSource;
  reason: "attempted" | "cooldown";
};

export type ModelSwitchDecision =
  | { action: "ignore" }
  | {
      action: "skip";
      reason: ModelSwitchSkipReason;
      match: RuleMatch;
      skipped: SkippedCandidate[];
    }
  | {
      action: "switch";
      match: RuleMatch;
      target: ModelCandidate;
      source: ModelSwitchSource;
      nextCandidateIndex: number;
      mode: "in_place" | "respawn" | "continue";
      /** Set when the recorded mode still depends on the live host. Diagnosis must not claim it was probed. */
      prerequisite?: "native_provider_switch";
      skipped: SkippedCandidate[];
    };

type ConfigIssue = { field: string; message: string; english: string };

const BUILTIN_RULES: readonly FaultRule[] = [
  {
    id: "builtin_http_402_balance",
    name: "402 / balance exhausted",
    category: "balance_exhausted",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`\b402\b|balance exhausted|usage balance|insufficient balance|out of balance|payment required|billing limit|insufficient credit|credit exhausted|out of credits?`,
    providerScope: null,
  },
  {
    id: "builtin_third_party_quota",
    name: "Third-party quota",
    category: "quota_exhausted",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`third-party quota|insufficient_quota|\bquota\b`,
    providerScope: null,
  },
  {
    id: "builtin_rate_limit_429",
    name: "429 / rate limit",
    category: "rate_limit",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`\b429\b|rate[\s_-]*limit|too many requests|usage limit|limit exceeded|\bresource[\s_-]+exhausted\b`,
    providerScope: null,
  },
  {
    id: "builtin_overloaded_529",
    name: "529 / overloaded",
    category: "overloaded",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`\b529\b|\boverloaded\b`,
    providerScope: null,
  },
  {
    id: "builtin_account_disabled",
    name: "Account disabled / ToS",
    category: "account_disabled",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`service(?:\s+has\s+been|\s+is)?\s+disabled|account(?:\s+has\s+been|\s+was|\s+is)?\s+(?:disabled|suspended|banned|terminated)|violation of terms of service`,
    providerScope: null,
  },
  {
    id: "builtin_upstream_404_model",
    name: "Upstream 404 / model not found",
    category: "model_unavailable",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`not_found\s*\(code\s*404\)|requested entity was not found|\bmodel_not_found\b|\bmodel\s+not\s+found\b|\bmodel(?:\s*[:=]\s*|\s+)[^\r\n]{1,120}\s+(?:does not exist|not found)\b`,
    providerScope: null,
  },
  {
    id: "builtin_acp_session_config",
    name: "ACP / provider startup config",
    category: "model_unavailable",
    enabled: true,
    builtin: true,
    matchType: "regex",
    pattern: String.raw`acp\s+session\s+does\s+not\s+expose\s+model\s+configuration|acp\s+model\s+configuration\s+(?:missing|unavailable)|acp\s+provider\s+[^\r\n]{1,80}\s+did\s+not\s+initialize`,
    providerScope: null,
  },
];

export function defaultFaultRules(): FaultRule[] {
  return BUILTIN_RULES.map((rule) => ({ ...rule }));
}

export function defaultModelSwitchConfig(): ModelSwitchConfig {
  return {
    version: 0,
    updatedAt: null,
    enabled: true,
    targetResolutionOrder: "mapping_first",
    sameProviderMode: "in_place_then_respawn",
    maxSwitchesPerRun: 5,
    cooldownSeconds: 0,
    rules: defaultFaultRules(),
    mappings: [],
    globalFallbackChain: [],
  };
}

export function channelCooldownKey(provider: string): string {
  const slash = provider.lastIndexOf("/");
  if (slash <= 0) return provider;
  return `${provider.slice(0, slash)}/*`;
}

export function cooldownPolicyForMatch(
  match: Pick<RuleMatch, "category">,
  currentProvider: string,
  configCooldownSeconds: number,
): { provider: string; seconds: number } | null {
  if (!currentProvider) return null;
  if (match.category === "account_disabled") {
    return {
      provider: channelCooldownKey(currentProvider),
      seconds: Math.max(configCooldownSeconds, ACCOUNT_DISABLED_COOLDOWN_SECONDS),
    };
  }
  if (configCooldownSeconds > 0) return { provider: currentProvider, seconds: configCooldownSeconds };
  return null;
}

export function isProviderCooled(cooledEntries: readonly string[], candidateProvider: string): boolean {
  for (const entry of cooledEntries) {
    if (entry === candidateProvider) return true;
    if (!entry.endsWith("/*")) continue;
    const prefix = entry.slice(0, -2);
    if (prefix && (candidateProvider === prefix || candidateProvider.startsWith(`${prefix}/`))) return true;
  }
  return false;
}

function candidateKey(candidate: ModelCandidate): string {
  return `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
}

function providerScopeMatches(scope: string | null, provider: string | null): boolean {
  if (!scope) return true;
  if (!provider) return false;
  return provider === scope || provider.startsWith(`${scope}/`);
}

export function matchFaultRule(text: string | null | undefined, provider: string | null, rules: readonly FaultRule[]): RuleMatch | null {
  const source = text ?? "";
  if (!source) return null;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!providerScopeMatches(rule.providerScope, provider)) continue;
    const found = matchPattern(source, rule);
    if (!found) continue;
    return { ruleId: rule.id, ruleName: rule.name, category: rule.category, excerpt: found };
  }
  return null;
}

export function regexIssue(pattern: string): "syntax" | "redos" | null {
  try {
    RegExp(pattern, "i");
  } catch {
    return "syntax";
  }
  return nestedRepeatingQuantifier(pattern) ? "redos" : null;
}

function switchTransport(currentProvider: string, targetProvider: string, mode: SameProviderMode): "in_place" | "respawn" | "continue" {
  const current = currentProvider.split("/")[0] ?? "";
  const target = targetProvider.split("/")[0] ?? "";
  if (!current || current !== target) return "continue";
  return mode === "respawn_only" ? "respawn" : "in_place";
}

export type DecideInput = {
  config: ModelSwitchConfig;
  errorText: string | null | undefined;
  current: ModelCandidate;
  stageCandidates: ModelCandidate[];
  candidateIndex: number;
  history: Array<{
    fromProvider: string;
    toProvider: string;
    fromModeId?: string | null;
    fromThinkingOptionId?: string | null;
    toModeId?: string | null;
    toThinkingOptionId?: string | null;
  }>;
  cooledProviders: readonly string[];
  switchesUsed?: number;
};

export function decideModelSwitch(input: DecideInput): ModelSwitchDecision {
  const match = matchFaultRule(input.errorText, input.current.provider, input.config.rules);
  if (!match) return { action: "ignore" };
  if (!input.config.enabled) return { action: "skip", reason: "disabled", match, skipped: [] };
  const used = input.switchesUsed ?? input.history.length;
  if (used >= input.config.maxSwitchesPerRun) return { action: "skip", reason: "max_switches_reached", match, skipped: [] };
  const attempted = attemptedKeys(input.current, input.history);
  const cooledEntries = input.cooledProviders.slice();
  if (match.category === "account_disabled" && input.current.provider.includes("/")) {
    const key = channelCooldownKey(input.current.provider);
    if (!cooledEntries.includes(key)) cooledEntries.push(key);
  }
  const skipped: SkippedCandidate[] = [];
  const pools = targetPools(input);
  let sawCooldown = false;
  let sawCandidate = false;
  for (const pool of pools) {
    for (const item of pool.items) {
      sawCandidate = true;
      if (isAttempted(attempted, item)) {
        skipped.push({ provider: item.provider, source: pool.source, reason: "attempted" });
        continue;
      }
      if (isProviderCooled(cooledEntries, item.provider)) {
        sawCooldown = true;
        skipped.push({ provider: item.provider, source: pool.source, reason: "cooldown" });
        continue;
      }
      const source = pool.source;
      const stageIndex = source === "stage_candidate"
        ? input.stageCandidates.findIndex((candidate, index) => index > input.candidateIndex && candidateKey(candidate) === candidateKey(item))
        : -1;
      const mode = switchTransport(input.current.provider, item.provider, input.config.sameProviderMode);
      return {
        action: "switch",
        match,
        target: item,
        source,
        nextCandidateIndex: source === "stage_candidate" && stageIndex >= 0 ? stageIndex : input.candidateIndex,
        mode,
        ...(mode === "continue" ? { prerequisite: "native_provider_switch" as const } : {}),
        skipped,
      };
    }
  }
  if (!sawCandidate) return { action: "skip", reason: "no_target", match, skipped };
  if (sawCooldown && skipped.some((item) => item.reason === "cooldown") && skipped.every((item) => item.reason === "cooldown" || item.reason === "attempted")) {
    const unattempted = skipped.filter((item) => item.reason !== "attempted");
    if (unattempted.length > 0 && unattempted.every((item) => item.reason === "cooldown")) {
      return { action: "skip", reason: "all_targets_in_cooldown", match, skipped };
    }
  }
  return { action: "skip", reason: "no_target", match, skipped };
}

export function validateModelSwitchBody(input: unknown, newId: (prefix: string) => string): { ok: true; value: Omit<ModelSwitchConfig, "version" | "updatedAt"> } | { ok: false; error: ConfigIssue } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: fail("config", "配置必须是对象。", "Configuration must be an object.") };
  const record = input as Record<string, unknown>;
  const enabled = boolField(record.enabled, "enabled");
  if (typeof enabled !== "boolean") return { ok: false, error: enabled };
  const targetResolutionOrder = enumField(record.targetResolutionOrder, TARGET_ORDERS, "targetResolutionOrder");
  if (typeof targetResolutionOrder !== "string") return { ok: false, error: targetResolutionOrder };
  const sameProviderMode = enumField(record.sameProviderMode, SAME_PROVIDER_MODES, "sameProviderMode");
  if (typeof sameProviderMode !== "string") return { ok: false, error: sameProviderMode };
  const maxSwitchesPerRun = intField(record.maxSwitchesPerRun, 1, 20, "maxSwitchesPerRun");
  if (typeof maxSwitchesPerRun !== "number") return { ok: false, error: maxSwitchesPerRun };
  const cooldownSeconds = intField(record.cooldownSeconds, 0, 86400, "cooldownSeconds");
  if (typeof cooldownSeconds !== "number") return { ok: false, error: cooldownSeconds };
  const rules = validateRules(record.rules, newId);
  if (!Array.isArray(rules)) return { ok: false, error: rules };
  const mappings = validateMappings(record.mappings, newId);
  if (!Array.isArray(mappings)) return { ok: false, error: mappings };
  const globalFallbackChain = validateCandidates(record.globalFallbackChain, 0, 16, "globalFallbackChain");
  if (!Array.isArray(globalFallbackChain)) return { ok: false, error: globalFallbackChain };
  return {
    ok: true,
    value: { enabled, targetResolutionOrder, sameProviderMode, maxSwitchesPerRun, cooldownSeconds, rules, mappings, globalFallbackChain },
  };
}

export function withResetBuiltins(config: ModelSwitchConfig): Omit<ModelSwitchConfig, "version" | "updatedAt"> {
  const custom = config.rules.filter((rule) => !rule.builtin);
  return {
    enabled: config.enabled,
    targetResolutionOrder: config.targetResolutionOrder,
    sameProviderMode: config.sameProviderMode,
    maxSwitchesPerRun: config.maxSwitchesPerRun,
    cooldownSeconds: config.cooldownSeconds,
    rules: [...defaultFaultRules(), ...custom],
    mappings: config.mappings,
    globalFallbackChain: config.globalFallbackChain,
  };
}

function targetPools(input: DecideInput): Array<{ source: ModelSwitchSource; items: ModelCandidate[] }> {
  const stage = input.stageCandidates.slice(Math.max(0, input.candidateIndex + 1));
  const mapping = mappingTargets(input.config.mappings, input.current.provider);
  const global = input.config.globalFallbackChain;
  const stagePool = { source: "stage_candidate" as const, items: stage };
  const mappingPool = { source: "mapping" as const, items: mapping };
  const globalPool = { source: "global_fallback" as const, items: global };
  return input.config.targetResolutionOrder === "stage_first"
    ? [stagePool, mappingPool, globalPool]
    : [mappingPool, stagePool, globalPool];
}

function mappingTargets(mappings: readonly ModelMapping[], provider: string): ModelCandidate[] {
  let targets: ModelCandidate[] = [];
  let bestRank = Number.POSITIVE_INFINITY;
  let bestIndex = Number.POSITIVE_INFINITY;
  mappings.forEach((mapping, index) => {
    if (!mapping.enabled) return;
    const rank = mappingRank(mapping.sourcePattern, provider);
    if (rank == null || rank > bestRank || (rank === bestRank && index >= bestIndex)) return;
    bestRank = rank;
    bestIndex = index;
    targets = mapping.targets;
  });
  return targets;
}

function mappingRank(pattern: string, provider: string): number | null {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    if (!prefix) return null;
    if (provider === prefix || provider.startsWith(`${prefix}/`)) return 1;
    return null;
  }
  return pattern === provider ? 0 : null;
}

function attemptedKeys(current: ModelCandidate, history: DecideInput["history"]): Set<string> {
  const keys = new Set<string>([candidateKey(current)]);
  for (const event of history) {
    keys.add(historyKey(event.fromProvider, event.fromModeId, event.fromThinkingOptionId));
    keys.add(historyKey(event.toProvider, event.toModeId, event.toThinkingOptionId));
  }
  return keys;
}

function historyKey(provider: string, modeId: string | null | undefined, thinkingOptionId: string | null | undefined): string {
  if (modeId === undefined && thinkingOptionId === undefined) return `${provider}\0*\0*`;
  return candidateKey({ provider, modeId: modeId ?? null, thinkingOptionId: thinkingOptionId ?? null });
}

function isAttempted(attempted: Set<string>, candidate: ModelCandidate): boolean {
  return attempted.has(candidateKey(candidate)) || attempted.has(`${candidate.provider}\0*\0*`);
}

function matchPattern(text: string, rule: FaultRule): string | null {
  if (rule.matchType === "keyword") {
    const needle = rule.pattern.toLowerCase();
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) return null;
    return clip(text.slice(index, index + rule.pattern.length));
  }
  if (regexIssue(rule.pattern)) return null;
  const found = new RegExp(rule.pattern, "i").exec(text);
  if (!found || found[0].length === 0) return null;
  return clip(found[0]);
}

function clip(value: string): string {
  return value.length > 180 ? value.slice(0, 180) : value;
}

function validateRules(value: unknown, newId: (prefix: string) => string): FaultRule[] | ConfigIssue {
  if (!Array.isArray(value)) return fail("rules", "规则必须是列表。", "Rules must be a list.");
  const builtins = new Map(defaultFaultRules().map((rule) => [rule.id, rule]));
  const seen = new Set<string>();
  const rules: FaultRule[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return fail("rules", "规则格式不对。", "A rule is malformed.");
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const builtin = builtins.get(id);
    if (builtin) {
      if (seen.has(builtin.id)) return fail("rules", "内置规则不能重复。", "A built-in rule is duplicated.");
      seen.add(builtin.id);
      if (typeof record.enabled !== "boolean") return fail("rules", "规则启用状态必须是布尔值。", "Rule enabled must be a boolean.");
      rules.push({ ...builtin, enabled: record.enabled });
      continue;
    }
    if (record.builtin === true || id.startsWith("builtin_")) return fail("rules", "不能新增或冒充内置规则。", "Built-in rules cannot be created or impersonated.");
    const name = boundedText(record.name, 1, 80, "rules");
    if (typeof name !== "string") return name;
    const category = enumField(record.category, FAULT_CATEGORIES, "rules");
    if (typeof category !== "string") return category;
    const matchType = enumField(record.matchType, MATCH_TYPES, "rules");
    if (typeof matchType !== "string") return matchType;
    const pattern = boundedText(record.pattern, 1, 500, "rules");
    if (typeof pattern !== "string") return pattern;
    if (matchType === "regex") {
      const issue = regexIssue(pattern);
      if (issue === "syntax") return fail("rules", "正则语法无效。", "The regular expression is invalid.");
      if (issue === "redos") return fail("rules", "正则有灾难性回溯风险。", "The regular expression can backtrack catastrophically.");
    }
    const providerScope = optionalScope(record.providerScope);
    if (providerScope !== null && typeof providerScope !== "string") return providerScope;
    if (typeof record.enabled !== "boolean") return fail("rules", "规则启用状态必须是布尔值。", "Rule enabled must be a boolean.");
    const ruleId = id || newId("msr");
    if (!/^msr_[A-Za-z0-9_-]{4,80}$/.test(ruleId)) return fail("rules", "自定义规则 id 无效。", "The custom rule id is invalid.");
    if (seen.has(ruleId)) return fail("rules", "规则 id 不能重复。", "Rule ids must be unique.");
    seen.add(ruleId);
    rules.push({ id: ruleId, name, category, enabled: record.enabled, builtin: false, matchType, pattern, providerScope });
  }
  for (const id of builtins.keys()) {
    if (!seen.has(id)) return fail("rules", "内置规则不能删除。", "Built-in rules cannot be deleted.");
  }
  return rules;
}

function validateMappings(value: unknown, newId: (prefix: string) => string): ModelMapping[] | ConfigIssue {
  if (!Array.isArray(value)) return fail("mappings", "来源映射必须是列表。", "Mappings must be a list.");
  if (value.length > 100) return fail("mappings", "来源映射太多。", "There are too many mappings.");
  const seen = new Set<string>();
  const mappings: ModelMapping[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return fail("mappings", "来源映射格式不对。", "A mapping is malformed.");
    const record = item as Record<string, unknown>;
    if (typeof record.enabled !== "boolean") return fail("mappings", "映射启用状态必须是布尔值。", "Mapping enabled must be a boolean.");
    const source = sourcePattern(record.sourcePattern);
    if (typeof source !== "string") return source;
    const targets = validateCandidates(record.targets, 1, 16, "mappings");
    if (!Array.isArray(targets)) return targets;
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : newId("msm");
    if (!/^msm_[A-Za-z0-9_-]{4,80}$/.test(id)) return fail("mappings", "映射 id 无效。", "The mapping id is invalid.");
    if (seen.has(id)) return fail("mappings", "映射 id 不能重复。", "Mapping ids must be unique.");
    seen.add(id);
    mappings.push({ id, enabled: record.enabled, sourcePattern: source, targets });
  }
  return mappings;
}

function validateCandidates(value: unknown, min: number, max: number, field: string): ModelCandidate[] | ConfigIssue {
  if (!Array.isArray(value)) return fail(field, "模型列表格式不对。", "The model list is malformed.");
  if (value.length < min || value.length > max) return fail(field, `模型数量必须是 ${min} 到 ${max} 个。`, `Provide between ${min} and ${max} models.`);
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];
  for (const item of value) {
    const candidate = readCandidate(item, field);
    if (!("provider" in candidate)) return candidate;
    const key = candidateKey(candidate);
    if (seen.has(key)) return fail(field, "模型不能重复。", "Models must be unique.");
    seen.add(key);
    candidates.push(candidate);
  }
  return candidates;
}

function readCandidate(value: unknown, field: string): ModelCandidate | ConfigIssue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(field, "模型格式不对。", "A model is malformed.");
  const record = value as Record<string, unknown>;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const format = providerModelIssue(provider);
  if (format) return fail(field, format, "A model must be provider/model.");
  const modeId = blank(record.modeId, field);
  if (modeId !== null && typeof modeId !== "string") return modeId;
  const thinkingOptionId = blank(record.thinkingOptionId, field);
  if (thinkingOptionId !== null && typeof thinkingOptionId !== "string") return thinkingOptionId;
  return { provider, modeId, thinkingOptionId };
}

export function providerModelIssue(provider: string): string | null {
  const slash = provider.indexOf("/");
  const name = slash > 0 ? provider.slice(0, slash) : "";
  const model = slash >= 0 ? provider.slice(slash + 1) : "";
  if (!name || !model || /\s/.test(provider) || name !== name.trim() || model !== model.trim()) return "模型必须是 provider/model。";
  if (name.length > 80 || model.length > 160) return "模型必须是 provider/model。";
  return null;
}

function sourcePattern(value: unknown): string | ConfigIssue {
  if (typeof value !== "string") return fail("mappings", "来源模型格式不对。", "The source pattern is malformed.");
  const pattern = value.trim();
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    if (!prefix || /\s/.test(prefix) || prefix.includes("*")) return fail("mappings", "来源通配必须是 provider 前缀加 /*。", "A source wildcard must be a provider prefix followed by /*.");
    return pattern;
  }
  if (providerModelIssue(pattern)) return fail("mappings", "来源模型必须是 provider/model，或前缀通配。", "A source must be provider/model or a prefix wildcard.");
  return pattern;
}

function optionalScope(value: unknown): string | null | ConfigIssue {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return fail("rules", "规则范围格式不对。", "The rule scope is malformed.");
  const scope = value.trim();
  if (!scope) return null;
  if (scope.length > 200 || /\s/.test(scope) || scope.includes("*")) return fail("rules", "规则范围必须是提供方前缀或精确 provider/model。", "Rule scope must be a provider prefix or an exact provider/model.");
  return scope;
}

function boundedText(value: unknown, min: number, max: number, field: string): string | ConfigIssue {
  if (typeof value !== "string") return fail(field, "文本格式不对。", "Text is malformed.");
  const text = value.trim();
  if (text.length < min || text.length > max) return fail(field, `文本长度必须是 ${min} 到 ${max}。`, `Text must be ${min} to ${max} characters.`);
  return text;
}

function blank(value: unknown, field: string): string | null | ConfigIssue {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return fail(field, "模式或思考档格式不对。", "Mode or thinking option is malformed.");
  const text = value.trim();
  if (!text || text.length > 80 || /\s/.test(text)) return fail(field, "模式或思考档格式不对。", "Mode or thinking option is malformed.");
  return text;
}

function boolField(value: unknown, field: string): boolean | ConfigIssue {
  if (typeof value !== "boolean") return fail(field, "必须是布尔值。", "Expected a boolean.");
  return value;
}

function enumField<T extends string>(value: unknown, allowed: readonly T[], field: string): T | ConfigIssue {
  if (typeof value !== "string" || !allowed.includes(value as T)) return fail(field, "取值不在允许范围内。", "Value is not allowed.");
  return value as T;
}

function intField(value: unknown, min: number, max: number, field: string): number | ConfigIssue {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return fail(field, `必须是 ${min} 到 ${max} 的整数。`, `Expected an integer from ${min} to ${max}.`);
  }
  return value;
}

function fail(field: string, message: string, english: string): ConfigIssue {
  return { field, message, english };
}

function nestedRepeatingQuantifier(source: string): boolean {
  const stack: boolean[] = [];
  let groupRepeats = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      groupRepeats = false;
      i += 2;
      continue;
    }
    if (ch === "[") {
      groupRepeats = false;
      i = skipClass(source, i);
      continue;
    }
    if (ch === "(") {
      stack.push(false);
      groupRepeats = false;
      i += 1;
      continue;
    }
    if (ch === ")") {
      groupRepeats = stack.pop() ?? false;
      i += 1;
      continue;
    }
    const next = readQuantifier(source, i);
    if (next != null) {
      if (isRepeatingQuantifier(source, i) && groupRepeats) return true;
      if (isRepeatingQuantifier(source, i) && stack.length > 0) stack[stack.length - 1] = true;
      groupRepeats = false;
      i = next;
      continue;
    }
    groupRepeats = false;
    i += 1;
  }
  return false;
}

function skipClass(source: string, start: number): number {
  let i = start + 1;
  if (source[i] === "^") i += 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === "]") return i + 1;
    i += 1;
  }
  return i;
}

function readQuantifier(source: string, index: number): number | null {
  const ch = source[index];
  if (ch === "+" || ch === "*" || ch === "?") return source[index + 1] === "?" ? index + 2 : index + 1;
  if (ch !== "{") return null;
  const end = source.indexOf("}", index + 1);
  if (end < 0 || !/^\d+(?:,\d*)?$/.test(source.slice(index + 1, end))) return null;
  return source[end + 1] === "?" ? end + 2 : end + 1;
}

function isRepeatingQuantifier(source: string, index: number): boolean {
  const ch = source[index];
  if (ch === "+" || ch === "*") return true;
  if (ch !== "{") return false;
  const end = source.indexOf("}", index + 1);
  const match = /^(\d+)(?:,(\d*))?$/.exec(source.slice(index + 1, end));
  if (!match) return false;
  const min = Number(match[1]);
  if (match[2] === undefined) return min > 1;
  if (match[2] === "") return true;
  return Number(match[2]) > 1;
}
