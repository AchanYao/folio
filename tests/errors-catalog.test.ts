import { describe, expect, it } from "vitest";
import { ERROR_CATALOG, fieldLabelEn, renderError, renderErrorHint, type ErrorEntry } from "../shared/errors.js";
import { agentErrors } from "../shared/errors/agent.js";
import { authErrors } from "../shared/errors/auth.js";
import { commonErrors } from "../shared/errors/common.js";
import { connectionErrors } from "../shared/errors/connection.js";
import { dictationErrors } from "../shared/errors/dictation.js";
import { eventErrors } from "../shared/errors/event.js";
import { hostErrors } from "../shared/errors/host.js";
import { httpErrors } from "../shared/errors/http.js";
import { paseoErrors } from "../shared/errors/paseo.js";
import { permissionProxyErrors } from "../shared/errors/permission-proxy.js";
import { projectErrors } from "../shared/errors/project.js";
import { promptTemplateErrors } from "../shared/errors/prompt-template.js";
import { resourceErrors } from "../shared/errors/resource.js";
import { reviewBriefErrors } from "../shared/errors/review-brief.js";
import { roleErrors } from "../shared/errors/role.js";
import { scheduleErrors } from "../shared/errors/schedule.js";
import { serviceErrors } from "../shared/errors/service.js";
import { setupErrors } from "../shared/errors/setup.js";
import { stageErrors } from "../shared/errors/stage.js";
import { storageErrors } from "../shared/errors/storage.js";
import { taskErrors } from "../shared/errors/task.js";
import { templateErrors } from "../shared/errors/template.js";
import { workflowErrors } from "../shared/errors/workflow.js";
import { workspaceToolsErrors } from "../shared/errors/workspace-tools.js";
import { workspaceTerminalsErrors } from "../shared/errors/workspace-terminals.js";

const shards: Record<string, Record<string, ErrorEntry>> = {
  common: commonErrors,
  http: httpErrors,
  auth: authErrors,
  task: taskErrors,
  agent: agentErrors,
  schedule: scheduleErrors,
  event: eventErrors,
  connection: connectionErrors,
  dictation: dictationErrors,
  project: projectErrors,
  promptTemplate: promptTemplateErrors,
  resource: resourceErrors,
  reviewBrief: reviewBriefErrors,
  role: roleErrors,
  workflow: workflowErrors,
  template: templateErrors,
  stage: stageErrors,
  setup: setupErrors,
  storage: storageErrors,
  paseo: paseoErrors,
  permissionProxy: permissionProxyErrors,
  host: hostErrors,
  service: serviceErrors,
  workspaceTools: workspaceToolsErrors,
  workspaceTerminals: workspaceTerminalsErrors,
};

const PLACEHOLDER = /\{([^{}]+)\}/g;

function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => (match[1] ?? "").trim()).sort();
}

describe("shared error catalog", () => {
  it("keeps every key unique across shards", () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const [shard, entries] of Object.entries(shards)) {
      for (const key of Object.keys(entries)) {
        const owner = seen.get(key);
        if (owner) duplicates.push(`${key} (${owner}, ${shard})`);
        else seen.set(key, shard);
      }
    }
    expect(duplicates).toEqual([]);
    expect(Object.keys(ERROR_CATALOG).sort()).toEqual([...seen.keys()].sort());
  });

  it("gives every entry non-empty Chinese and English copy with matching placeholders", () => {
    const problems: string[] = [];
    for (const [key, entry] of Object.entries(ERROR_CATALOG) as Array<[string, ErrorEntry]>) {
      for (const language of ["zh", "en"] as const) {
        if (!entry[language].trim()) problems.push(`${key}: empty ${language}`);
      }
      if (placeholders(entry.zh).join(",") !== placeholders(entry.en).join(",")) {
        problems.push(`${key}: placeholder mismatch`);
      }
      if (entry.hint) {
        if (!entry.hint.zh.trim()) problems.push(`${key}: empty zh hint`);
        if (!entry.hint.en.trim()) problems.push(`${key}: empty en hint`);
        if (placeholders(entry.hint.zh).join(",") !== placeholders(entry.hint.en).join(",")) {
          problems.push(`${key}: hint placeholder mismatch`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("renders parameters per language and translates the field label only in English", () => {
    expect(renderError("field.must_be_text", "zh", { label: "默认模板" })).toBe("默认模板需要是文字。");
    expect(renderError("field.must_be_text", "en", { label: "默认模板" })).toBe("Default template must be a string.");
    expect(renderError("field.must_be_text", "en", { label: "id" })).toBe("id must be a string.");
    expect(renderError("comment.notify_targets", "zh")).toBe("通知目标必须是至多 30 个阶段 ID 的列表。");
    expect(renderError("schedule.cadence_shape", "en")).toBe("cadence must be { type: 'cron', expression }.");
    expect(fieldLabelEn(" 会话 ")).toBe("Session");
    expect(fieldLabelEn("unknown")).toBe("unknown");
  });

  it("exposes hints only for entries that declare one", () => {
    expect(renderErrorHint("auth.bad_passphrase", "en")).toBeUndefined();
    expect(renderErrorHint("http.internal", "zh")).toBeUndefined();
  });

  it("keeps the credential hints available for the login error", () => {
    expect(renderError("hint.demo_passphrase", "zh")).toBe("示例站点口令为 demo-owner。");
    expect(renderError("hint.demo_passphrase", "en")).toBe("The demo passphrase is demo-owner.");
    expect(renderError("hint.check_passphrase", "en")).toBe("Check the passphrase and try again.");
  });
});