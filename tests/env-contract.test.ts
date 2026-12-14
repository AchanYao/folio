import { describe, expect, it } from "vitest";
import { toolEnvFromProcess } from "../cli/mcp-tools.js";
import { DEFAULT_PORT as serverDefaultPort } from "../server/config.js";
import {
  BASE_URL_ENV_NAMES,
  DEFAULT_BASE_URL,
  DEFAULT_PORT,
  STAGE_CONTEXT_ENV_NAMES,
  TOKEN_ENV_NAMES,
  attachmentEnvBaseUrl,
  attachmentEnvToken,
  definedEnv,
  hasStageContext,
  legacyCliBaseUrl,
  legacyCliToken,
  stageInjectedBaseUrl,
  stageInjectedToken,
  trimmedEnv,
  truthyEnv,
} from "../shared/env-contract.js";

const baseNames = ["FOLIO_BASE_URL", "DESK_URL"] as const;
const tokenNames = ["FOLIO_TOKEN", "DESK_TOKEN"] as const;

describe("shared env contract", () => {
  it("freezes the loopback default and the alias order", () => {
    expect(DEFAULT_PORT).toBe(47321);
    expect(DEFAULT_BASE_URL).toBe("http://127.0.0.1:47321");
    expect(serverDefaultPort).toBe(DEFAULT_PORT);
    expect(BASE_URL_ENV_NAMES).toEqual(baseNames);
    expect(TOKEN_ENV_NAMES).toEqual(tokenNames);
    expect(STAGE_CONTEXT_ENV_NAMES).toEqual(["FOLIO_TASK_ID", "FOLIO_STAGE_RUN_ID"]);
  });

  it("keeps a present empty string ahead of a later alias", () => {
    expect(definedEnv({ FOLIO_BASE_URL: "", DESK_URL: "http://desk.example" }, baseNames)).toBe("");
    expect(definedEnv({ DESK_PORT: "" }, ["DESK_PORT"])).toBe("");
    expect(definedEnv({ DESK_URL: "http://desk.example" }, baseNames)).toBe("http://desk.example");
    expect(definedEnv({}, baseNames)).toBeUndefined();
  });

  it("falls through empty legacy CLI values to the default and strips one slash", () => {
    expect(truthyEnv({ FOLIO_BASE_URL: "", DESK_URL: "http://desk.example/" }, baseNames)).toBe("http://desk.example/");
    expect(truthyEnv({ FOLIO_BASE_URL: "  " }, baseNames)).toBe("  ");
    expect(legacyCliBaseUrl({})).toBe(DEFAULT_BASE_URL);
    expect(legacyCliBaseUrl({ FOLIO_BASE_URL: "", DESK_URL: "http://desk.example/" })).toBe("http://desk.example");
    expect(legacyCliBaseUrl({ FOLIO_BASE_URL: "http://folio.example//" })).toBe("http://folio.example/");
    expect(legacyCliBaseUrl({ FOLIO_BASE_URL: "  " })).toBe("  ");
    expect(legacyCliToken({})).toBe("");
    expect(legacyCliToken({ FOLIO_TOKEN: "", DESK_TOKEN: "desk-token" })).toBe("desk-token");
    expect(legacyCliToken({ FOLIO_TOKEN: "folio-token", DESK_TOKEN: "desk-token" })).toBe("folio-token");
    expect(toolEnvFromProcess({ FOLIO_BASE_URL: "", DESK_URL: "http://desk.example/", DESK_TOKEN: "desk-token" })).toEqual({
      base: "http://desk.example",
      token: "desk-token",
    });
    expect(toolEnvFromProcess({})).toEqual({ base: DEFAULT_BASE_URL, token: "" });
  });

  it("treats blank attachment values as missing and does not invent the default address", () => {
    expect(attachmentEnvBaseUrl({ FOLIO_BASE_URL: "  ", DESK_URL: " http://desk.example/ " })).toBe("http://desk.example/");
    expect(attachmentEnvBaseUrl({ FOLIO_BASE_URL: "  ", DESK_URL: "   " })).toBeUndefined();
    expect(attachmentEnvBaseUrl({})).toBeUndefined();
    expect(attachmentEnvToken({ FOLIO_TOKEN: " folio-token ", DESK_TOKEN: "desk-token" })).toBe("folio-token");
    expect(attachmentEnvToken({ FOLIO_TOKEN: "\n", DESK_TOKEN: "  " })).toBeUndefined();
    expect(trimmedEnv({ FOLIO_CONFIG_PATH: "  " }, ["FOLIO_CONFIG_PATH"])).toBeUndefined();
    expect(trimmedEnv({ FOLIO_CONFIG_PATH: " /tmp/folio.json " }, ["FOLIO_CONFIG_PATH"])).toBe("/tmp/folio.json");
  });

  it("reads an injected stage only from FOLIO_* and ignores legacy names", () => {
    expect(hasStageContext({ FOLIO_TASK_ID: "  ", FOLIO_STAGE_RUN_ID: "run_stage" })).toBe(true);
    expect(hasStageContext({ FOLIO_TASK_ID: "  ", FOLIO_STAGE_RUN_ID: " " })).toBe(false);
    expect(hasStageContext({})).toBe(false);
    expect(stageInjectedToken({ FOLIO_TOKEN: "  ", DESK_TOKEN: "desk-token" })).toBeUndefined();
    expect(stageInjectedBaseUrl({ FOLIO_BASE_URL: "", DESK_URL: "http://desk.example" })).toBeUndefined();
    expect(stageInjectedBaseUrl({ FOLIO_BASE_URL: " http://stage.example/ " })).toBe("http://stage.example/");
    expect(stageInjectedToken({ FOLIO_TOKEN: " stage-token ", DESK_TOKEN: "desk-token" })).toBe("stage-token");
  });
});
