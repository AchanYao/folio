import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { httpError } from "../server/errors.js";
import { errorBody } from "../server/i18n.js";
import { authed, boot, cleanup, login } from "./helpers.js";

let desk: (OpenedFolio & { root: string }) | undefined;
afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
  desk = undefined;
});

const ENGLISH = { language: "en", explicit: true } as const;

describe("catalog-backed error rendering", () => {
  it("localizes a migrated human error and keeps both copies for a language switch", async () => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const created = await opened.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST", body: JSON.stringify({ name: "Catalog" }),
    }));
    const { project } = await created.json() as { project: { id: string } };
    const response = await opened.app.request(`http://localhost/api/projects/${project.id}`, authed(auth, {
      method: "PATCH",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify({ version: 0, maxConcurrency: 101 }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: {
      code: "resource_field_retired",
      message: "Field maxConcurrency has been retired in favor of unified resource pools. Configure resource pools and stage resource claims instead.",
      translations: {
        "zh-CN": { message: "字段 maxConcurrency 已随统一资源池退役，不再接受写入。请改用调度设置中的资源池与阶段资源声明。" },
        en: { message: "Field maxConcurrency has been retired in favor of unified resource pools. Configure resource pools and stage resource claims instead." },
      },
    } });
  });

  it("keeps legacy requests Chinese-only", () => {
    const error = httpError(400, "bad_concurrency", "project.max_concurrency");
    expect(errorBody(error, { language: "zh-CN", explicit: false })).toEqual({
      code: "bad_concurrency",
      message: "最大并行数必须是 0 到 100 的整数。",
    });
  });

  it("serves the newly added English copy for keys that had none", () => {
    expect(errorBody(httpError(400, "bad_field", "stage.send_back_draft_pending_boolean"), ENGLISH)).toEqual({
      code: "bad_field",
      message: "The send-back draft's reconciliation status must be a boolean.",
      translations: {
        "zh-CN": { message: "打回草稿的待对账状态需要是布尔值。" },
        en: { message: "The send-back draft's reconciliation status must be a boolean." },
      },
    });
    expect(errorBody(httpError(400, "bad_field", "agent.migrate_tasks_boolean"), ENGLISH).message).toBe("migrateTasks must be a boolean.");
  });

  it("interpolates the translated field label and renders hint entries", () => {
    const injected = errorBody(httpError(400, "bad_field", "field.must_be_text", { label: "默认模板" }), ENGLISH);
    expect(injected.message).toBe("Default template must be a string.");
    expect(injected.translations?.["zh-CN"].message).toBe("默认模板需要是文字。");
    const login = errorBody(httpError(401, "bad_passphrase", "auth.bad_passphrase", undefined, {
      hintKey: "hint.demo_passphrase",
    }), ENGLISH);
    expect(login).toEqual({
      code: "bad_passphrase",
      message: "Incorrect passphrase.",
      hint: "The demo passphrase is demo-owner.",
      translations: {
        "zh-CN": { message: "口令不对。", hint: "示例站点口令为 demo-owner。" },
        en: { message: "Incorrect passphrase.", hint: "The demo passphrase is demo-owner." },
      },
    });
  });

  it("keeps explicit English overrides winning over the catalog", () => {
    const error = httpError(400, "bad_field", "field.must_be_text", { label: "流程名" }, { englishMessage: "流程名 must be text." });
    expect(errorBody(error, ENGLISH).message).toBe("流程名 must be text.");
    expect(error.message).toBe("流程名需要是文字。");
  });

  it("serves the agent API in standard English regardless of the language header", async () => {
    const opened = desk = await boot();
    const response = await opened.app.request("http://localhost/api/agent/v1/tasks/nope", {
      headers: { authorization: "Bearer desk_none", "x-folio-language": "en", "accept-language": "en" },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: {
      code: "agent_auth", message: "The token is invalid or revoked.",
    } });
  });
});