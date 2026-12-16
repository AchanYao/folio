import { expect, it } from "vitest";
import {
  decideModelSwitch,
  defaultFaultRules,
  defaultModelSwitchConfig,
  regexIssue,
  validateModelSwitchBody,
  withResetBuiltins,
  type DecideInput,
  type FaultRule,
  type ModelSwitchConfig,
} from "../shared/model-switch.js";
import type { ModelCandidate } from "../shared/dto/connection.js";

const balance = "402 Grok Build usage balance exhausted (stopReason=error, model=viate/grok-4.7)";
const thirdParty = "Third-party quota reached. Please switch to Gemini models.";
const devin = "429 devin quota is exhausted";

function candidate(provider: string): ModelCandidate {
  return { provider, modeId: null, thinkingOptionId: null };
}

function decide(patch: Partial<DecideInput> & Pick<DecideInput, "errorText" | "current">) {
  return decideModelSwitch({
    config: defaultModelSwitchConfig(),
    stageCandidates: [],
    candidateIndex: 0,
    history: [],
    cooledProviders: [],
    ...patch,
  });
}

function configWith(rules: FaultRule[], patch: Partial<ModelSwitchConfig> = {}): ModelSwitchConfig {
  return { ...defaultModelSwitchConfig(), ...patch, rules };
}

it("matches the built-in balance, quota, and rate samples in builtin order", () => {
  expect(decide({ errorText: balance, current: candidate("omp/viate/grok-4.7") })).toMatchObject({
    action: "skip", reason: "no_target", match: { ruleId: "builtin_http_402_balance" },
  });
  expect(decide({ errorText: thirdParty, current: candidate("antigravity/claude") })).toMatchObject({
    match: { ruleId: "builtin_third_party_quota" },
  });
  expect(decide({ errorText: devin, current: candidate("devin/agent") })).toMatchObject({
    match: { ruleId: "builtin_third_party_quota" },
  });
  expect(decide({ errorText: "HTTP 429 too many requests", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_rate_limit_429" },
  });
});

it("does not treat auth, client, transport, or idle text as a switchable fault", () => {
  for (const errorText of ["401 unauthorized", "403 forbidden", "400 bad request", "connect ECONNREFUSED 127.0.0.1:9", "disk full", "代理已经停下，但没有调用交付。"]) {
    expect(decide({ errorText, current: candidate("omp/a"), stageCandidates: [candidate("omp/a"), candidate("omp/b")] }).action).toBe("ignore");
  }
});

it("applies a custom keyword or regex with and without a provider scope", () => {
  const custom: FaultRule = {
    id: "msr_customscope01", name: "scoped", category: "custom", enabled: true, builtin: false,
    matchType: "keyword", pattern: "special-fault", providerScope: "antigravity",
  };
  const rules = [custom, ...defaultFaultRules()];
  expect(decide({
    config: configWith(rules),
    errorText: "special-fault",
    current: candidate("antigravity/gemini"),
    stageCandidates: [candidate("antigravity/gemini"), candidate("antigravity/other")],
  })).toMatchObject({ action: "switch", match: { ruleId: custom.id }, target: { provider: "antigravity/other" } });
  expect(decide({
    config: configWith(rules),
    errorText: "special-fault",
    current: candidate("omp/a"),
    stageCandidates: [candidate("omp/a"), candidate("omp/b")],
  }).action).toBe("ignore");
  const regex: FaultRule = { ...custom, id: "msr_customregex01", providerScope: null, matchType: "regex", pattern: "special[- ]fault" };
  expect(decide({
    config: configWith([regex, ...defaultFaultRules()]),
    errorText: "special fault",
    current: candidate("omp/a"),
    stageCandidates: [candidate("omp/a"), candidate("codex/b")],
  })).toMatchObject({ action: "switch", mode: "continue", prerequisite: "native_provider_switch", source: "stage_candidate" });
});

it("prefers an exact mapping over a prefix and keeps the stage cursor for mapping and global targets", () => {
  const config = defaultModelSwitchConfig();
  config.mappings = [
    { id: "msm_prefix0001", enabled: true, sourcePattern: "omp/viate/*", targets: [candidate("omp/prefix")] },
    { id: "msm_exact00001", enabled: true, sourcePattern: "omp/viate/grok", targets: [candidate("omp/exact")] },
  ];
  config.globalFallbackChain = [candidate("codex/global")];
  const stage = [candidate("omp/viate/grok"), candidate("omp/stage")];
  expect(decide({ config, errorText: balance, current: stage[0]!, stageCandidates: stage })).toMatchObject({
    action: "switch", source: "mapping", target: { provider: "omp/exact" }, nextCandidateIndex: 0, mode: "in_place",
  });
  config.targetResolutionOrder = "stage_first";
  expect(decide({ config, errorText: balance, current: stage[0]!, stageCandidates: stage })).toMatchObject({
    source: "stage_candidate", target: { provider: "omp/stage" }, nextCandidateIndex: 1,
  });
  config.mappings = [];
  config.targetResolutionOrder = "mapping_first";
  expect(decide({ config, errorText: balance, current: stage[0]!, stageCandidates: stage })).toMatchObject({
    source: "stage_candidate", target: { provider: "omp/stage" }, nextCandidateIndex: 1,
  });
  expect(decide({ config, errorText: balance, current: candidate("other/a"), stageCandidates: [candidate("other/a")] })).toMatchObject({
    source: "global_fallback", target: { provider: "codex/global" }, nextCandidateIndex: 0, mode: "continue", prerequisite: "native_provider_switch",
  });
});

it("stops at the run limit, refuses a model already tried, and skips cooled targets", () => {
  const stage = [candidate("omp/a"), candidate("omp/b"), candidate("omp/c")];
  const config = defaultModelSwitchConfig();
  config.maxSwitchesPerRun = 1;
  expect(decide({
    config, errorText: balance, current: stage[1]!, stageCandidates: stage, candidateIndex: 1, history: [{ fromProvider: "omp/a", toProvider: "omp/b" }],
  })).toMatchObject({ action: "skip", reason: "max_switches_reached" });
  config.maxSwitchesPerRun = 5;
  expect(decide({
    config, errorText: balance, current: stage[1]!, stageCandidates: stage, candidateIndex: 1,
    history: [{ fromProvider: "omp/a", toProvider: "omp/b", fromModeId: null, fromThinkingOptionId: null, toModeId: null, toThinkingOptionId: null }],
  })).toMatchObject({ action: "switch", target: { provider: "omp/c" } });
  config.mappings = [{ id: "msm_back000001", enabled: true, sourcePattern: "omp/b", targets: [candidate("omp/a")] }];
  config.targetResolutionOrder = "mapping_first";
  expect(decide({
    config, errorText: balance, current: stage[1]!, stageCandidates: [candidate("omp/b")],
    history: [{ fromProvider: "omp/a", toProvider: "omp/b", fromModeId: null, toModeId: null }],
  })).toMatchObject({ action: "skip", reason: "no_target" });
  config.mappings = [{ id: "msm_cool000001", enabled: true, sourcePattern: "omp/a", targets: [candidate("omp/b"), candidate("omp/c")] }];
  expect(decide({
    config, errorText: balance, current: candidate("omp/a"), stageCandidates: [candidate("omp/a")], cooledProviders: ["omp/b"],
  })).toMatchObject({ action: "switch", target: { provider: "omp/c" }, skipped: [{ provider: "omp/b", reason: "cooldown" }] });
  expect(decide({
    config, errorText: balance, current: candidate("omp/a"), stageCandidates: [candidate("omp/a")], cooledProviders: ["omp/b", "omp/c"],
  })).toMatchObject({ action: "skip", reason: "all_targets_in_cooldown" });
  config.enabled = false;
  expect(decide({ config, errorText: balance, current: candidate("omp/a"), stageCandidates: stage })).toMatchObject({ action: "skip", reason: "disabled" });
});

it("rejects catastrophic or invalid regular expressions and restores built-ins without dropping custom policy", () => {
  expect(regexIssue("(a+)+")).toBe("redos");
  expect(regexIssue("(")).toBe("syntax");
  expect(regexIssue("quota")).toBeNull();
  const ids = ["msr_custom0001", "msm_custom0001"];
  const body = {
    ...defaultModelSwitchConfig(),
    enabled: false,
    rules: [...defaultFaultRules(), { id: "msr_custom0001", name: "mine", category: "custom", enabled: true, builtin: false, matchType: "regex", pattern: "(a+)+", providerScope: null }],
    mappings: [{ id: "msm_custom0001", enabled: true, sourcePattern: "omp/*", targets: [candidate("codex/fallback")] }],
    globalFallbackChain: [candidate("codex/fallback")],
  };
  expect(validateModelSwitchBody(body, (prefix) => ids.shift() ?? `${prefix}_xxxx`).ok).toBe(false);
  const customIndex = defaultFaultRules().length;
  body.rules[customIndex] = { ...body.rules[customIndex]!, pattern: "mine" };
  const saved = validateModelSwitchBody(body, () => { throw new Error("id already present"); });
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  const reset = withResetBuiltins({ ...saved.value, version: 3, updatedAt: "2026-12-09T00:00:00.000Z" });
  expect(reset.enabled).toBe(false);
  expect(reset.mappings).toEqual(saved.value.mappings);
  expect(reset.globalFallbackChain).toEqual(saved.value.globalFallbackChain);
  expect(reset.rules.map((rule) => rule.id)).toEqual([...defaultFaultRules().map((rule) => rule.id), "msr_custom0001"]);
  expect(reset.rules.filter((rule) => rule.builtin).every((rule) => rule.enabled)).toBe(true);
  const impersonated = { ...body, rules: [...defaultFaultRules(), { ...body.rules[customIndex], id: "builtin_fake", builtin: true }] };
  expect(validateModelSwitchBody(impersonated, () => "msr_unused0001").ok).toBe(false);
});
