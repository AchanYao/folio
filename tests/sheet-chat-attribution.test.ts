import { describe, expect, it } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { ChatBinding, ChatEntry } from "../shared/dto/stage-chat.js";
import {
  attributeSessionEntries, attributionRuns, linkCommentRoutes, parseFolioChatClientId, parseReuseClientId,
  reuseAnchorClientId, sessionRuns,
} from "../client/src/views/detail/sheet/stage-chat-attribution.js";
import { bindingDeliveryKey, commentDeliveries, deliveryKey, entryDeliveryKey, runBinding, sessionKey, type SheetRun } from "../client/src/views/detail/sheet/stage-chat-types.js";

const binding: ChatBinding = { connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1" };

function run(id: string, startedAt: string, extra: Partial<SheetRun> = {}): SheetRun {
  return {
    id, taskStageId: `stg_${id}`, status: "running", connectionId: binding.connectionId, paseoAgentId: binding.agentId,
    paseoEndpointGeneration: binding.endpointGeneration, spawnNonce: `nonce_${id}`, startedAt, finishedAt: null,
    ...extra,
  };
}

function entry(seq: number, extra: Partial<ChatEntry> = {}): ChatEntry {
  return {
    seq, startSeq: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], turnId: `turn_${seq}`,
    kind: "assistant", text: `text ${seq}`, timestamp: "2026-12-31T10:00:00.000Z", ...extra,
  };
}

function comment(id: string, notifications: CommentDto["notifications"]): Pick<CommentDto, "id" | "notifications"> {
  return { id, notifications };
}

describe("C10 session attribution", () => {
  it("splits shared reuse sessions by native anchors and prefers the verified delivery target for late entries", () => {
    const runA = run("run_a", "2026-12-31T10:00:00.000Z", { spawnNonce: "na" });
    const runB = run("run_b", "2026-12-31T10:05:00.000Z", { spawnNonce: "nb" });
    const entries: ChatEntry[] = [
      entry(1, { kind: "user", clientMessageId: "member-native", turnId: "t1" }),
      entry(2, { kind: "assistant", turnId: "t1" }),
      entry(5, { kind: "user", clientMessageId: reuseAnchorClientId("run_b", "nb"), turnId: "t5" }),
      entry(6, { kind: "assistant", turnId: "t5" }),
      entry(8, { kind: "user", clientMessageId: "folio-chat:run_a:abc", turnId: "late-turn", text: "late from A" }),
      entry(9, { kind: "assistant", turnId: "late-turn", text: "reply to late" }),
      entry(10, { kind: "user", clientMessageId: "folio-chat:run_b:def", turnId: "t10" }),
    ];
    const result = attributeSessionEntries({ entries, runs: attributionRuns([runB, runA]), binding });
    expect(result.bySeq.get(1)).toEqual({ kind: "run", runId: "run_a", proof: "native-window" });
    expect(result.bySeq.get(2)).toEqual({ kind: "run", runId: "run_a", proof: "native-window" });
    expect(result.bySeq.get(5)).toEqual({ kind: "run", runId: "run_b", proof: "native-window" });
    expect(result.bySeq.get(6)).toEqual({ kind: "run", runId: "run_b", proof: "native-window" });
    // Late out-of-order delivery from A inside B's window stays targeted at A, never counted as B's work turn.
    expect(result.bySeq.get(8)).toEqual({ kind: "late-target", runId: "run_a", windowRunId: "run_b" });
    // The reply sharing the late turn cannot be proven to belong to a stage.
    expect(result.bySeq.get(9)).toEqual({ kind: "unproven", reason: "unknown-origin" });
    expect(result.bySeq.get(10)).toEqual({ kind: "run", runId: "run_b", proof: "delivery-target" });
    expect(result.missingAnchorRunIds).toEqual([]);
  });

  it("never uses timestamps for boundaries and reports missing anchors instead of assigning to an old stage", () => {
    const runA = run("run_a", "2026-12-31T10:00:00.000Z", { spawnNonce: "na" });
    const attached = run("run_b", "2026-12-31T10:05:00.000Z", { spawnNonce: null });
    const entries: ChatEntry[] = [
      entry(1, { kind: "user", clientMessageId: "member-1", timestamp: "2030-01-01T00:00:00.000Z" }),
      entry(2, { kind: "assistant", timestamp: "2030-01-01T00:00:01.000Z" }),
    ];
    const result = attributeSessionEntries({ entries, runs: attributionRuns([runA, attached]), binding });
    expect(result.missingAnchorRunIds).toEqual(["run_b"]);
    expect(result.bySeq.get(1)).toEqual({ kind: "unproven", reason: "anchor-missing" });
    expect(result.bySeq.get(2)).toEqual({ kind: "unproven", reason: "anchor-missing" });
  });

  it("treats a reused anchor that scrolled out of the loaded window as missing until earlier pages load", () => {
    const runA = run("run_a", "2026-12-31T10:00:00.000Z");
    const runB = run("run_b", "2026-12-31T10:05:00.000Z");
    const entries: ChatEntry[] = [entry(40), entry(41), entry(42)];
    const result = attributeSessionEntries({ entries, runs: attributionRuns([runA, runB]), binding });
    expect(result.missingAnchorRunIds).toEqual(["run_b"]);
    expect(result.bySeq.get(40)).toEqual({ kind: "unproven", reason: "anchor-missing" });
    const withAnchor = attributeSessionEntries({
      entries: [entry(30, { kind: "user", clientMessageId: reuseAnchorClientId("run_b", "nonce_run_b") }), ...entries],
      runs: attributionRuns([runA, runB]), binding,
    });
    expect(withAnchor.bySeq.get(30)).toEqual({ kind: "run", runId: "run_b", proof: "native-window" });
    expect(withAnchor.bySeq.get(40)?.kind).toBe("run");
  });

  it("keeps attached external sessions unproven without an anchor and accepts verified targets only", () => {
    const solo = run("run_a", "2026-12-31T10:00:00.000Z", { spawnNonce: null, externalSession: true });
    const unproven = attributeSessionEntries({ entries: [entry(1)], runs: attributionRuns([solo]), binding });
    expect(unproven.bySeq.get(1)).toEqual({ kind: "unproven", reason: "external-session" });
    const foreignTarget = attributeSessionEntries({
      entries: [entry(1, { kind: "user", clientMessageId: "folio-chat:run_other:abc" })],
      runs: attributionRuns([solo]), binding,
    });
    expect(foreignTarget.bySeq.get(1)).toEqual({ kind: "unproven", reason: "unknown-origin" });
    const ownTarget = attributeSessionEntries({
      entries: [entry(1, { kind: "user", clientMessageId: "folio-chat:run_a:abc" })],
      runs: attributionRuns([solo]), binding,
    });
    expect(ownTarget.bySeq.get(1)).toEqual({ kind: "run", runId: "run_a", proof: "delivery-target" });
  });

  it("only links runs that share the full session binding", () => {
    const runA = run("run_a", "2026-12-31T10:00:00.000Z");
    const other = run("run_c", "2026-12-31T10:01:00.000Z", { paseoEndpointGeneration: 5 });
    const otherAgent = run("run_d", "2026-12-31T10:02:00.000Z", { paseoAgentId: "agt_2" });
    expect(runBinding(other)).toEqual({ ...binding, endpointGeneration: 5 });
    expect(sessionRuns([runA, other, otherAgent], binding).map((item) => item.id)).toEqual(["run_a"]);
    expect(sessionKey(binding)).toBe("con_1\u00004\u0000agt_1");
  });

  it("parses message ids without guessing run scope", () => {
    expect(parseFolioChatClientId("folio-chat:run_1:8e0b0e1c")).toEqual({ runId: "run_1", kind: "direct", commentId: null });
    expect(parseFolioChatClientId("folio-chat:run_1:comment:cmt_9")).toEqual({ runId: "run_1", kind: "comment", commentId: "cmt_9" });
    expect(parseFolioChatClientId("reuse:run_1:nonce")).toBeNull();
    expect(parseReuseClientId("reuse:run_1:nonce")).toEqual({ runId: "run_1", nonce: "nonce" });
  });
});

describe("four-tuple route merge", () => {
  it("merges a delivered comment with its chat entry only on the exact connection/generation/agent/message tuple", () => {
    const delivery = { ...binding, messageId: "folio-chat:run_a:comment:cmt_1" };
    const entries: ChatEntry[] = [
      entry(3, { kind: "user", clientMessageId: delivery.messageId }),
      entry(4, { kind: "assistant" }),
    ];
    const comments = [comment("cmt_1", [{ stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "sent", delivery }])];
    const linked = linkCommentRoutes(comments, entries, binding);
    expect([...linked.linkedCommentIds]).toEqual(["cmt_1"]);
    expect([...linked.hiddenChatSeqs]).toEqual([3]);

    const otherConnection = linkCommentRoutes(comments, entries, { ...binding, connectionId: "con_2" });
    expect(otherConnection.hiddenChatSeqs.size).toBe(0);
    expect(otherConnection.links[0]?.chatSeq).toBeNull();
    const otherGeneration = linkCommentRoutes(comments, entries, { ...binding, endpointGeneration: 5 });
    expect(otherGeneration.hiddenChatSeqs.size).toBe(0);
    const otherAgent = linkCommentRoutes(comments, entries, { ...binding, agentId: "agt_9" });
    expect(otherAgent.hiddenChatSeqs.size).toBe(0);
  });

  it("never guesses a delivery for old receipts without delivery and never fuzzy-matches text", () => {
    const oldComment = comment("cmt_old", [{ stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "sent" }]);
    expect(commentDeliveries(oldComment)).toEqual([]);
    const linked = linkCommentRoutes([oldComment], [entry(1, { kind: "user", clientMessageId: "folio-chat:run_a:xyz", text: "same" })], binding);
    expect(linked.hiddenChatSeqs.size).toBe(0);
    expect(linked.linkedCommentIds.size).toBe(0);
    expect(entryDeliveryKey(binding, entry(1, { kind: "user", clientMessageId: "reuse:run_a:nonce" }))).toBeNull();
    expect(deliveryKey({ ...binding, messageId: "m" })).toBe(bindingDeliveryKey(binding, "m"));
  });
});
