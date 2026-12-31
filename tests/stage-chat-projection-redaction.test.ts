import { describe, expect, it } from "vitest";
import { projectChatEntry, projectLiveEntry, type TimelineItem } from "../server/paseo/chat-projection.js";
import { redactSensitiveText } from "../server/redact.js";

const literal = ["boundary", "credential", "not-a-real-secret"].join("-");
const spacedLiteral = "credential\t\tboundary";
const tokenStem = ["desk", ""].join("_");
const redact = (text: string) => redactSensitiveText(text, [literal, spacedLiteral]);
const tail = " ".padEnd(80, "z");

describe("bounded stage chat previews", () => {
  it.each<{ name: string; limit: number; head: string; item: TimelineItem }>([
    { name: "known secret in a tool argument", limit: 512, head: "boundary", item: { type: "tool_call", name: "read", detail: { type: "read", filePath: `${"x".repeat(494)}/${literal}${tail}` } } },
    { name: "URL userinfo in a tool", limit: 512, head: "audituser", item: { type: "tool_call", name: "fetch", detail: { type: "fetch", url: `${"x".repeat(481)} https://audituser:${literal}@example.com${tail}` } } },
    { name: "token-like text in a status item", limit: 1000, head: `${tokenStem}A`, item: { type: "todo", items: [{ text: `${"x".repeat(982)} ${tokenStem}${"A".repeat(32)}${tail}` }] } },
    { name: "a literal changed by tool whitespace normalization", limit: 512, head: "credential", item: { type: "tool_call", name: "shell", detail: { type: "shell", command: `${"x".repeat(490)} ${spacedLiteral}${tail}` } } },
    { name: "known secret in a provider change", limit: 1000, head: "boundary", item: { type: "provider_switch", fromProvider: "x".repeat(985), toProvider: `${literal}${tail}` } },
    { name: "known secret in compaction", limit: 1000, head: "boundary", item: { type: "compaction", trigger: `${"x".repeat(985)} ${literal}${tail}` } },
    { name: "known secret in a plugin", limit: 1000, head: "boundary", item: { type: "plugin", kind: `${"x".repeat(985)} ${literal}${tail}` } },
  ])("redacts $name before clipping page and live projections", ({ limit, head, item }) => {
    const higher = projectChatEntry({ seq: 1, item }, redact);
    const live = projectLiveEntry({ agentId: "agent", seq: 1, epoch: "epoch", event: { type: "timeline", item } }, 1, redact);
    expect(higher?.text).toHaveLength(limit);
    expect(higher?.text).not.toContain(head);
    expect(higher?.text).toContain("[REDACTED]");
    expect(live?.text).toBe(higher?.text);
  });
});
