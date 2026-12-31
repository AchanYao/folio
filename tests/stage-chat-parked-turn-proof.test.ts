import type { PaseoClient } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { normalizeAgent, type RawAgentSnapshot } from "../server/paseo/normalize.js";
import { readParkedTurnHumanMessages } from "../server/paseo/parked-turn-proof.js";

const timestamp = "2026-12-31T00:00:00.000Z";
const rawAgent = { id: "agt_p", status: "running", activeTurn: { turnId: "t_mix", startedAt: timestamp }, updatedAt: timestamp, pendingPermissions: [] };
const snap = normalizeAgent(rawAgent as unknown as RawAgentSnapshot);

function userEntry(seq: number, clientMessageId: string, turnId = "t_mix") {
  return { turnId, seqStart: seq, seqEnd: seq, item: { type: "user_message", text: "msg", clientMessageId } };
}

function assistantEntry(seq: number, turnId = "t_mix") {
  return { turnId, seqStart: seq, seqEnd: seq, item: { type: "assistant_message", text: "ok" } };
}

function fakeClient(pages: Array<Record<string, unknown>>): PaseoClient {
  return { agents: { ref: () => ({ timeline: { refetch: async () => pages.shift() } }) } } as unknown as PaseoClient;
}

function tailPage(patch: Record<string, unknown>): Record<string, unknown> {
  return {
    agentId: "agt_p",
    agent: rawAgent,
    epoch: "e1",
    hasNewer: false,
    hasOlder: false,
    gap: false,
    staleCursor: false,
    startCursor: { epoch: "e1", seq: 1 },
    entries: [],
    ...patch,
  };
}

describe("parked turn proof retirement relevance", () => {
  it("accepts an unrelated historical retirement before the active turn", async () => {
    const proof = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1"), assistantEntry(5)],
        retirements: [{ retireFromSeq: 1, seq: 3 }],
      }),
    ]), "agt_p", snap);
    expect(proof).toEqual({
      turnId: "t_mix",
      openerMessageId: "folio-chat:run_1:comment:cmt_1",
      humanMessageIds: ["folio-chat:run_1:comment:cmt_1"],
    });
  });

  it("accepts a retirement ending exactly at the active turn start and one entirely after the turn", async () => {
    const boundary = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1"), assistantEntry(5)],
        retirements: [{ retireFromSeq: 1, seq: 4 }],
      }),
    ]), "agt_p", snap);
    expect(boundary?.humanMessageIds).toEqual(["folio-chat:run_1:comment:cmt_1"]);

    const later = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1"), assistantEntry(5)],
        retirements: [{ retireFromSeq: 6, seq: 8 }],
      }),
    ]), "agt_p", snap);
    expect(later?.humanMessageIds).toEqual(["folio-chat:run_1:comment:cmt_1"]);
  });

  it("ignores unrelated retirements recorded on an older walked page", async () => {
    const proof = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        hasOlder: true,
        startCursor: { epoch: "e1", seq: 6 },
        entries: [userEntry(6, "folio-chat:run_1:comment:cmt_2")],
      }),
      {
        agentId: "agt_p",
        agent: rawAgent,
        epoch: "e1",
        hasNewer: true,
        hasOlder: false,
        gap: false,
        staleCursor: false,
        startCursor: { epoch: "e1", seq: 5 },
        entries: [assistantEntry(5, "t_old")],
        retirements: [{ retireFromSeq: 1, seq: 3 }],
      },
    ]), "agt_p", snap);
    expect(proof).toEqual({
      turnId: "t_mix",
      openerMessageId: "folio-chat:run_1:comment:cmt_2",
      humanMessageIds: ["folio-chat:run_1:comment:cmt_2"],
    });
  });

  it("still rejects retirements that overlap active turn rows or are malformed", async () => {
    const overlapping = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1"), assistantEntry(5)],
        retirements: [{ retireFromSeq: 4, seq: 6 }],
      }),
    ]), "agt_p", snap);
    expect(overlapping).toBeNull();

    const touchingEnd = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1"), assistantEntry(5)],
        retirements: [{ retireFromSeq: 5, seq: 7 }],
      }),
    ]), "agt_p", snap);
    expect(touchingEnd).toBeNull();

    const malformed = await readParkedTurnHumanMessages(fakeClient([
      tailPage({
        startCursor: { epoch: "e1", seq: 4 },
        entries: [userEntry(4, "folio-chat:run_1:comment:cmt_1")],
        retirements: [{ retireFromSeq: "1", seq: 2 }],
      }),
    ]), "agt_p", snap);
    expect(malformed).toBeNull();
  });
});
