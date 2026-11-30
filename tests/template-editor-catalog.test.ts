import { describe, expect, it } from "vitest";
import {
  catalogConnectionPatch,
  clearRejectedCatalog,
  knownCatalogConnectionId,
  templateSaveDecision,
  stageCatalogConnectionId,
  upsertTemplate,
} from "../client/src/views/template-catalog.js";

const mac = "con_mac";
const remote = "con_remote";
const override = "con_override";

describe("template editor catalog host", () => {
  it("treats a missing or unknown host as unselected and omits it instead of sending null", () => {
    expect(knownCatalogConnectionId(mac, [remote, mac])).toBe(mac);
    expect(knownCatalogConnectionId("", [mac])).toBe("");
    expect(knownCatalogConnectionId("con_deleted", [remote, mac])).toBe("");
    expect(catalogConnectionPatch(mac, [remote, mac])).toEqual({ catalogConnectionId: mac });
    expect(catalogConnectionPatch("con_deleted", [remote, mac])).toEqual({});
    expect(catalogConnectionPatch("", [mac])).toEqual({});
    expect(JSON.stringify(catalogConnectionPatch("con_deleted", [mac]))).not.toContain("null");
  });

  it("uses a stage override for that stage's catalog and otherwise the saved template host", () => {
    expect(stageCatalogConnectionId(override, remote, [mac, remote, override])).toBe(override);
    expect(stageCatalogConnectionId("", remote, [mac, remote])).toBe(remote);
    expect(stageCatalogConnectionId("", "con_deleted", [mac, remote])).toBe("");
    expect(stageCatalogConnectionId(override, "con_deleted", [mac, remote])).toBe(override);
  });

  it("drops only the catalog host when the server rejects it, and keeps the rest of the draft", () => {
    const draft = { name: "仍在编辑", catalogConnectionId: "con_deleted", stages: [{ name: "验收" }] };
    expect(clearRejectedCatalog(draft)).toEqual({ name: "仍在编辑", catalogConnectionId: "", stages: [{ name: "验收" }] });
    expect(draft.catalogConnectionId).toBe("con_deleted");
    const empty = { catalogConnectionId: "" };
    expect(clearRejectedCatalog(empty)).toBe(empty);
  });

  it("updates the template list from a save, but does not take back a switched or newer draft", () => {
    const saved = { id: "tpl_a", name: "已保存的 A", catalogConnectionId: mac };
    const other = { id: "tpl_b", name: "另一份流程", catalogConnectionId: remote };
    const request = { session: 1, draft: 2, templateId: "tpl_a" };

    const updated = { ...saved, name: "改过的 A" };
    expect(upsertTemplate([saved, other], updated)).toEqual([updated, other]);
    expect(upsertTemplate([other], saved)).toEqual([other, saved]);

    expect(templateSaveDecision({ id: "tpl_a" }, 1, 2, request)).toBe("reset");
    expect(templateSaveDecision({ id: null }, 4, 1, { session: 4, draft: 1, templateId: null })).toBe("reset");
    expect(templateSaveDecision({ id: null }, 4, 3, { session: 4, draft: 1, templateId: null })).toBe("adopt-created-id");
    expect(templateSaveDecision({ id: "tpl_b" }, 2, 3, request)).toBe("list-only");
    expect(templateSaveDecision({ id: "tpl_a" }, 1, 3, request)).toBe("list-only");
    expect(templateSaveDecision(null, 1, 2, request)).toBe("list-only");
    expect(templateSaveDecision({ id: null }, 5, 2, { session: 4, draft: 1, templateId: null })).toBe("list-only");
  });
});
