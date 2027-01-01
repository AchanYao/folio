import { Buffer } from "node:buffer";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DICTATION_AUDIO_FORMAT,
  type HostControlFeaturesDto,
} from "../shared/dto/workspace-controls.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { DictationManagerOptions } from "../server/paseo/dictation.js";
import {
  registerDaemonAccess,
  type DaemonConnectionStatus,
  type DaemonControlAccess,
  type DaemonDictationEvent,
  type DaemonWorkspaceEntry,
} from "../server/paseo/daemon-registry.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

function voiceFeatures(patch: Partial<HostControlFeaturesDto> = {}): HostControlFeaturesDto {
  return {
    unarchiveAgent: true,
    uploadedImageAttachments: true,
    agentConfigApply: true,
    providerSwitching: true,
    nonAgentMessageQueue: true,
    timelineRewindOperations: true,
    providerSubagents: true,
    workspaceArchiveWarnings: true,
    workspaceArchiveUndo: true,
    workspaceRecovery: true,
    agentForkContext: true,
    dictation: true,
    dictationReason: "Local STT ready",
    realtimeVoice: true,
    realtimeVoiceReason: "Realtime available",
    workspaceTerminals: false,
    ...patch,
  };
}

type MockDictationHost = {
  access: DaemonControlAccess;
  features: HostControlFeaturesDto;
  started: Array<{ dictationId: string; format: string }>;
  chunks: Array<{ dictationId: string; seq: number; audio: string; format: string }>;
  finished: Array<{ dictationId: string; finalSeq: number }>;
  canceled: string[];
  emitStatus: (status: DaemonConnectionStatus) => void;
  emitEvent: (event: DaemonDictationEvent) => void;
  statusListenerCount: () => number;
  eventListenerCount: () => number;
  autoAck: boolean;
  startDelayMs: number;
  startError: Error | null;
  finishText: string;
  finishDelayMs: number;
};

function createMockDictationHost(featurePatch: Partial<HostControlFeaturesDto> = {}): MockDictationHost {
  const features = voiceFeatures(featurePatch);
  const statusListeners = new Set<(s: DaemonConnectionStatus) => void>();
  const eventListeners = new Set<(e: DaemonDictationEvent) => void>();
  let currentStatus: DaemonConnectionStatus = { status: "connected" };

  const host: MockDictationHost = {
    features,
    started: [],
    chunks: [],
    finished: [],
    canceled: [],
    autoAck: true,
    startDelayMs: 0,
    startError: null,
    finishText: "你好世界",
    finishDelayMs: 0,
    emitStatus(next) {
      currentStatus = next;
      for (const listener of [...statusListeners]) listener(next);
    },
    emitEvent(ev) {
      for (const listener of [...eventListeners]) listener(ev);
    },
    statusListenerCount: () => statusListeners.size,
    eventListenerCount: () => eventListeners.size,
    access: null as unknown as DaemonControlAccess,
  };

  const wsEntry = {
    id: "ws_voice",
    name: "voice-ws",
    title: "Voice Workspace",
    workspaceDirectory: "/repo/voice",
    workspaceKind: "directory",
    status: "running",
  } as unknown as DaemonWorkspaceEntry;

  host.access = {
    getServerInfoFeatures: () => ({ ...host.features }),
    fetchWorkspaces: async () => ({ entries: [wsEntry], pageInfo: { hasMore: false, nextCursor: null } }),
    findWorkspace: async (id) => (id === "ws_voice" ? wsEntry : null),
    createWorkspace: async () => ({ error: null } as never),
    setWorkspaceTitle: async () => ({ title: null }),
    inspectWorkspaceArchive: async () => ({ requestId: "req", results: [], error: null }),
    archiveWorkspace: async () => ({ requestId: "req", workspaceId: "ws_voice", archivedAt: null, error: null }),
    undoWorkspaceArchive: async () => undefined,
    inspectWorkspaceRecovery: async () => ({ kind: "unavailable", workspaceId: "ws_voice", reason: "none", message: "" }),
    restoreWorkspace: async () => undefined,
    getDirectorySuggestions: async () => ({ requestId: "req", directories: [], entries: [], error: null }),
    getBranchSuggestions: async () => ({ branches: [], error: null }),
    fetchAgent: async () => null,
    createAgent: async () => ({} as never),
    refreshAgent: async () => null,
    sendMessage: async () => ({}),
    cancelAgent: async () => undefined,
    listAgentQueue: async () => ({ held: false, items: [] }),
    withdrawAgentQueueItem: async () => ({ withdrawn: false, reason: "not_found" }),
    promoteAgentQueueItem: async () => ({ promoted: false, reason: "not_found" }),
    applyAgentConfig: async () => undefined,
    setAgentModel: async () => undefined,
    setAgentMode: async () => undefined,
    setAgentThinkingOption: async () => undefined,
    switchAgentProvider: async () => ({}),
    listCommands: async () => ({ requestId: "req", agentId: "agt_voice_1", commands: [], error: null }),
    uploadFile: async () => ({ requestId: "req", file: null, error: null }),
    buildAgentForkContext: async () => ({ requestId: "req", context: "", error: null } as never),
    rewindAgent: async () => ({ requestId: "req", ok: true } as never),
    listProviderSubagents: async () => ({ requestId: "req", subagents: [], supported: false } as never),
    fetchProviderSubagentTimeline: async () => ({ requestId: "req", entries: [], hasOlder: false } as never),
    fetchAgentTimeline: async () => ({ entries: [], hasOlder: false } as never),
    subscribeConnectionStatus: (listener) => {
      statusListeners.add(listener);
      listener(currentStatus);
      return () => statusListeners.delete(listener);
    },
    subscribeDictationEvents: (handler) => {
      eventListeners.add(handler);
      return () => eventListeners.delete(handler);
    },
    startDictationStream: async (dictationId, format) => {
      host.started.push({ dictationId, format });
      if (host.startDelayMs > 0) await new Promise((r) => setTimeout(r, host.startDelayMs));
      if (host.startError) throw host.startError;
      host.emitEvent({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: -1 } });
    },
    sendDictationStreamChunk: (dictationId, seq, audio, format) => {
      host.chunks.push({ dictationId, seq, audio, format });
      if (host.autoAck) {
        queueMicrotask(() => {
          host.emitEvent({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
        });
      }
    },
    finishDictationStream: async (dictationId, finalSeq) => {
      host.finished.push({ dictationId, finalSeq });
      if (host.finishDelayMs > 0) await new Promise((r) => setTimeout(r, host.finishDelayMs));
      return { dictationId, text: host.finishText };
    },
    cancelDictationStream: (dictationId) => {
      host.canceled.push(dictationId);
    },
  };

  return host;
}

async function setupDesk(
  featurePatch: Partial<HostControlFeaturesDto> = {},
  dictationOptions?: Omit<DictationManagerOptions, "bridge">,
) {
  const host = createMockDictationHost(featurePatch);
  const root = await mkdtemp(path.join(tmpdir(), "folio-dictation-"));
  const opened = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_PASEO_WEB_URL: "https://paseo.example.test" },
    {
      dictationOptions,
      opener: () => {
        const session = new FakeSession();
        session.getServerId = () => "srv_test_host";
        session.agents = [{
          id: "agt_voice_1",
          title: "Voice Agent",
          provider: "codex",
          model: "gpt-5",
          cwd: "/repo/voice",
          status: "idle",
          activeTurn: null,
          pendingPermissions: [],
          attentionReason: null,
          requiresAttention: false,
          lastError: null,
          archivedAt: null,
          updatedAt: "2026-12-31T10:00:00.000Z",
          background: false,
          workspaceId: "ws_voice",
        }];
        registerDaemonAccess(session, host.access);
        return session;
      },
    },
  );
  const desk = { ...opened, root };
  desks.push(desk);
  const passphrase = fixturePassphrase(desk.store);
  const session = await login(desk.app, passphrase);
  const createRes = await desk.app.request(
    "http://localhost/api/connections",
    authed(session, {
      method: "POST",
      body: JSON.stringify({ name: "Mac", url: "ws://127.0.0.1:6767/ws" }),
    }),
  );
  expect(createRes.status).toBe(201);
  const { connection } = (await createRes.json()) as { connection: { id: string } };
  const watchRes = await desk.app.request(
    `http://localhost/api/connections/${connection.id}/watch`,
    authed(session, { method: "POST" }),
  );
  expect(watchRes.status).toBe(200);
  return { desk, host, passphrase, session, connectionId: connection.id };
}

function pcmBase64(bytes = 64): string {
  return Buffer.alloc(bytes, 0x11).toString("base64");
}

function postJson(
  desk: OpenedFolio,
  urlPath: string,
  session: { cookie: string; csrf: string },
  body: unknown = {},
) {
  return desk.app.request(
    `http://localhost${urlPath}`,
    authed(session, { method: "POST", body: JSON.stringify(body) }),
  );
}

describe("human dictation API & invariants", () => {
  it("runs start -> chunks -> finish end-to-end and issues server-owned dictationId", async () => {
    const { desk, host, session, connectionId } = await setupDesk();
    const startRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session, {
      dictationId: "client-spoofed-id",
      format: DICTATION_AUDIO_FORMAT,
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as { dictationId: string; format: string; maxDurationMs: number; idleTimeoutMs: number; chunkMaxBytes: number };
    expect(started.dictationId).toMatch(/^dct_/);
    expect(started.dictationId).not.toBe("client-spoofed-id");
    expect(started.format).toBe(DICTATION_AUDIO_FORMAT);
    expect(started.maxDurationMs).toBe(180_000);
    expect(started.idleTimeoutMs).toBe(15_000);
    expect(started.chunkMaxBytes).toBe(131_072);

    const chunk0 = await postJson(desk, `/api/connections/${connectionId}/dictation/${started.dictationId}/chunks`, session, {
      seq: 0,
      audio: pcmBase64(64),
      format: DICTATION_AUDIO_FORMAT,
    });
    expect(chunk0.status).toBe(200);
    await expect(chunk0.json()).resolves.toEqual({ ok: true, seq: 0, ackSeq: 0 });

    const chunk1 = await postJson(desk, `/api/connections/${connectionId}/dictation/${started.dictationId}/chunks`, session, {
      seq: 1,
      audio: pcmBase64(64),
      format: DICTATION_AUDIO_FORMAT,
    });
    expect(chunk1.status).toBe(200);
    await expect(chunk1.json()).resolves.toEqual({ ok: true, seq: 1, ackSeq: 1 });

    const finishRes = await postJson(desk, `/api/connections/${connectionId}/dictation/${started.dictationId}/finish`, session, {
      finalSeq: 1,
    });
    expect(finishRes.status).toBe(200);
    await expect(finishRes.json()).resolves.toEqual({ dictationId: started.dictationId, text: "你好世界" });
    expect(host.finished).toEqual([{ dictationId: started.dictationId, finalSeq: 1 }]);
  });

  it("enforces INV-1 session isolation, human auth, and logout cancellation", async () => {
    const { desk, host, passphrase, session: sessionA, connectionId } = await setupDesk();
    const sessionB = await login(desk.app, passphrase);

    // Unauthenticated & Agent bearer rejected
    const unauth = await desk.app.request(`http://localhost/api/connections/${connectionId}/dictation/start`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer desk_fake_token" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);

    const startRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, sessionA);
    const { dictationId } = (await startRes.json()) as { dictationId: string };

    // Cross-session access returns 404 dictation_not_found
    for (const [suffix, body] of [
      ["chunks", { seq: 0, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT }],
      ["finish", { finalSeq: 0 }],
      ["cancel", {}],
    ] as const) {
      const res = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/${suffix}`, sessionB, body);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("dictation_not_found");
    }

    // Logout cancels session A's active stream
    const logoutRes = await desk.app.request("http://localhost/api/auth/logout", authed(sessionA, { method: "POST" }));
    expect(logoutRes.status).toBe(200);
    expect(host.canceled).toContain(dictationId);
  });

  it("enforces INV-2 monotonic seq, single in-flight chunk, and non-negative finalSeq", async () => {
    const { desk, host, session, connectionId } = await setupDesk();
    host.autoAck = false;
    const startRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    const { dictationId } = (await startRes.json()) as { dictationId: string };

    // Finish before any chunk -> 400 dictation_no_audio; negative finalSeq -> 400 bad_field
    const noAudio = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/finish`, session, { finalSeq: 0 });
    expect(noAudio.status).toBe(400);
    expect(((await noAudio.json()) as { error: { code: string } }).error.code).toBe("dictation_no_audio");

    const negFinish = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/finish`, session, { finalSeq: -1 });
    expect(negFinish.status).toBe(400);
    expect(((await negFinish.json()) as { error: { code: string } }).error.code).toBe("bad_field");

    // Out-of-order seq=1 rejected before forwarding to Paseo
    const outOfOrder = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 1, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    expect(outOfOrder.status).toBe(409);
    expect(((await outOfOrder.json()) as { error: { code: string } }).error.code).toBe("dictation_seq_mismatch");
    expect(host.chunks).toHaveLength(0);

    // Concurrent chunk while seq=0 awaits ACK -> 409 dictation_chunk_in_flight
    const inflight = postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 0, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    await new Promise((r) => setTimeout(r, 10));
    const concurrent = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 1, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    expect(concurrent.status).toBe(409);
    expect(((await concurrent.json()) as { error: { code: string } }).error.code).toBe("dictation_chunk_in_flight");

    host.emitEvent({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: 0 } });
    expect((await inflight).status).toBe(200);

    // Mismatched finalSeq -> 409 dictation_seq_mismatch
    const wrongFinal = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/finish`, session, { finalSeq: 2 });
    expect(wrongFinal.status).toBe(409);
    expect(((await wrongFinal.json()) as { error: { code: string } }).error.code).toBe("dictation_seq_mismatch");
  });

  it("enforces INV-3 validation, body/chunk/stream limits, idle TTL, max duration, and concurrency caps", async () => {
    const { desk, host, session, connectionId } = await setupDesk(
      {},
      { idleTimeoutMs: 60, maxRecordingDurationMs: 120, serverRecordingGraceMs: 30, maxStreamRawBytes: 128 },
    );

    const badFmt = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session, { format: "audio/webm" });
    expect(badFmt.status).toBe(400);
    expect(((await badFmt.json()) as { error: { code: string } }).error.code).toBe("dictation_unsupported_format");

    const startRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    const { dictationId } = (await startRes.json()) as { dictationId: string };

    // Per-session concurrency limit (1) -> 429 dictation_busy
    const busyRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    expect(busyRes.status).toBe(429);
    expect(((await busyRes.json()) as { error: { code: string } }).error.code).toBe("dictation_busy");

    // Invalid base64 & odd PCM16 length -> 400 dictation_invalid_audio
    for (const badAudio of ["!!!invalid!!!", Buffer.from([1, 2, 3]).toString("base64"), ""]) {
      const res = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
        seq: 0, audio: badAudio, format: DICTATION_AUDIO_FORMAT,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("dictation_invalid_audio");
    }

    // Raw chunk > 128 KiB -> 413 dictation_chunk_too_large
    const bigChunk = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 0, audio: pcmBase64(131_074), format: DICTATION_AUDIO_FORMAT,
    });
    expect(bigChunk.status).toBe(413);
    expect(((await bigChunk.json()) as { error: { code: string } }).error.code).toBe("dictation_chunk_too_large");

    // Body > 256 KiB -> 413 too_large
    const hugeBody = await postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 0, audio: "A".repeat(260 * 1024), format: DICTATION_AUDIO_FORMAT,
    });
    expect(hugeBody.status).toBe(413);
    expect(((await hugeBody.json()) as { error: { code: string } }).error.code).toBe("too_large");

    // Wait for 60ms idle TTL -> auto-canceled and slot freed
    await new Promise((r) => setTimeout(r, 95));
    expect(host.canceled).toContain(dictationId);

    // New stream enforces maxStreamRawBytes (128 B) -> 413 dictation_duration_exceeded
    const s2 = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    expect(s2.status).toBe(201);
    const { dictationId: id2 } = (await s2.json()) as { dictationId: string };
    expect((await postJson(desk, `/api/connections/${connectionId}/dictation/${id2}/chunks`, session, {
      seq: 0, audio: pcmBase64(100), format: DICTATION_AUDIO_FORMAT,
    })).status).toBe(200);
    const overBytes = await postJson(desk, `/api/connections/${connectionId}/dictation/${id2}/chunks`, session, {
      seq: 1, audio: pcmBase64(40), format: DICTATION_AUDIO_FORMAT,
    });
    expect(overBytes.status).toBe(413);
    expect(((await overBytes.json()) as { error: { code: string } }).error.code).toBe("dictation_duration_exceeded");

    // Entering finishing BEFORE recording timer expires is NOT killed by recording timer
    host.finishDelayMs = 190;
    const s3 = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    const { dictationId: id3 } = (await s3.json()) as { dictationId: string };
    expect((await postJson(desk, `/api/connections/${connectionId}/dictation/${id3}/chunks`, session, {
      seq: 0, audio: pcmBase64(32), format: DICTATION_AUDIO_FORMAT,
    })).status).toBe(200);
    const fin = await postJson(desk, `/api/connections/${connectionId}/dictation/${id3}/finish`, session, { finalSeq: 0 });
    expect(fin.status).toBe(200);
  });

  it("enforces per-connection concurrency cap (2) across separate human sessions", async () => {
    const { desk, passphrase, session: s1, connectionId } = await setupDesk();
    const s2 = await login(desk.app, passphrase);
    const s3 = await login(desk.app, passphrase);
    expect((await postJson(desk, `/api/connections/${connectionId}/dictation/start`, s1)).status).toBe(201);
    expect((await postJson(desk, `/api/connections/${connectionId}/dictation/start`, s2)).status).toBe(201);
    const third = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, s3);
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: { code: string } }).error.code).toBe("dictation_busy");
  });

  it("enforces INV-4 disconnect, silent reconnect object swap, and dictation_stream_error abort", async () => {
    const { desk, host, session, connectionId } = await setupDesk();
    host.autoAck = false;
    const startRes = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    const { dictationId } = (await startRes.json()) as { dictationId: string };

    const pendingChunk = postJson(desk, `/api/connections/${connectionId}/dictation/${dictationId}/chunks`, session, {
      seq: 0, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    await new Promise((r) => setTimeout(r, 10));
    // Silent reconnect: new object ref even with status "connected"
    host.emitStatus({ status: "connected" });
    const res = await pendingChunk;
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("dictation_host_disconnected");

    // Stream error from daemon aborts in-flight chunk
    const s2 = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    const { dictationId: id2 } = (await s2.json()) as { dictationId: string };
    const p2 = postJson(desk, `/api/connections/${connectionId}/dictation/${id2}/chunks`, session, {
      seq: 0, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    await new Promise((r) => setTimeout(r, 10));
    host.emitEvent({ type: "dictation_stream_error", payload: { dictationId: id2, error: "STT engine crashed", retryable: true } });
    const r2 = await p2;
    expect(r2.status).toBe(502);
    expect(((await r2.json()) as { error: { code: string } }).error.code).toBe("dictation_stream_error");
  });

  it("enforces INV-5 capabilities passthrough, webhook rejection, and workspace/agent paseoUrl", async () => {
    const { desk, host, session, connectionId } = await setupDesk({ dictation: false, realtimeVoice: true });

    const unsupported = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    expect(unsupported.status).toBe(409);
    expect(((await unsupported.json()) as { error: { code: string } }).error.code).toBe("dictation_unsupported");

    const whRes = await postJson(desk, "/api/connections", session, {
      name: "Hook",
      driverType: "webhook",
      url: "https://hook.example.test/run",
    });
    expect(whRes.status).toBe(201);
    const { connection: wh } = (await whRes.json()) as { connection: { id: string } };
    const whDictate = await postJson(desk, `/api/connections/${wh.id}/dictation/start`, session);
    expect(whDictate.status).toBe(400);
    expect(((await whDictate.json()) as { error: { code: string } }).error.code).toBe("unsupported_driver_capability");

    host.features.dictation = true;
    const listRes = await desk.app.request("http://localhost/api/connections", authed(session));
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { connections: Array<{ id: string; hostFeatures?: HostControlFeaturesDto }> };
    const paseoConn = listData.connections.find((c) => c.id === connectionId);
    const hookConn = listData.connections.find((c) => c.id === wh.id);
    expect(paseoConn?.hostFeatures?.dictation).toBe(true);
    expect(paseoConn?.hostFeatures?.realtimeVoice).toBe(true);
    expect(hookConn?.hostFeatures).toBeUndefined();

    const wsRes = await desk.app.request(
      `http://localhost/api/connections/${connectionId}/workspaces/ws_voice`,
      authed(session),
    );
    expect(wsRes.status).toBe(200);
    const wsData = (await wsRes.json()) as {
      workspace: { paseoUrl?: string | null };
      agents: Array<{ id: string; paseoUrl?: string | null }>;
      hostFeatures: HostControlFeaturesDto;
    };
    expect(wsData.workspace.paseoUrl).toBe("https://paseo.example.test/h/srv_test_host/workspace/ws_voice");
    expect(wsData.agents[0]?.paseoUrl).toBe("https://paseo.example.test/h/srv_test_host/agent/agt_voice_1");
    expect(wsData.hostFeatures.realtimeVoice).toBe(true);
  });

  it("aborts active stream on connection retarget (endpoint_generation change) and enforces global concurrency cap", async () => {
    const { desk, passphrase, session: s1, connectionId: conn1 } = await setupDesk(
      {},
      { maxGlobal: 3, maxPerConnection: 2, maxPerSession: 1 },
    );
    // Add a second live Paseo connection so we can hit global cap (3) across 2 hosts
    const create2 = await postJson(desk, "/api/connections", s1, { name: "Mac2", url: "ws://127.0.0.1:6768/ws" });
    expect(create2.status).toBe(201);
    const { connection: c2 } = (await create2.json()) as { connection: { id: string } };
    expect((await desk.app.request(`http://localhost/api/connections/${c2.id}/watch`, authed(s1, { method: "POST" }))).status).toBe(200);

    const s2 = await login(desk.app, passphrase);
    const s3 = await login(desk.app, passphrase);
    const s4 = await login(desk.app, passphrase);
    const r1 = await postJson(desk, `/api/connections/${conn1}/dictation/start`, s1);
    expect(r1.status).toBe(201);
    const { dictationId: id1 } = (await r1.json()) as { dictationId: string };
    expect((await postJson(desk, `/api/connections/${conn1}/dictation/start`, s2)).status).toBe(201);
    expect((await postJson(desk, `/api/connections/${c2.id}/dictation/start`, s3)).status).toBe(201);
    // 4th across global limit 3 -> 429 dictation_busy
    const r4 = await postJson(desk, `/api/connections/${c2.id}/dictation/start`, s4);
    expect(r4.status).toBe(429);
    expect(((await r4.json()) as { error: { code: string } }).error.code).toBe("dictation_busy");

    // Retarget conn1 -> increments endpoint_generation and aborts active streams on conn1
    const patchRes = await desk.app.request(
      `http://localhost/api/connections/${conn1}`,
      authed(s1, { method: "PATCH", body: JSON.stringify({ url: "ws://127.0.0.1:6777/ws" }) }),
    );
    expect(patchRes.status).toBe(200);
    const chunkAfterRetarget = await postJson(desk, `/api/connections/${conn1}/dictation/${id1}/chunks`, s1, {
      seq: 0, audio: pcmBase64(), format: DICTATION_AUDIO_FORMAT,
    });
    expect(chunkAfterRetarget.status).toBe(404);
    expect(((await chunkAfterRetarget.json()) as { error: { code: string } }).error.code).toBe("dictation_not_found");
  });

  it("does not leak DaemonClient listeners when subscribeConnectionStatus emits non-connected synchronously on /start", async () => {
    const { desk, host, session, connectionId } = await setupDesk();
    host.emitStatus({ status: "disconnected" });

    const res = await postJson(desk, `/api/connections/${connectionId}/dictation/start`, session);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("dictation_host_disconnected");
    expect(host.statusListenerCount()).toBe(0);
    expect(host.eventListenerCount()).toBe(0);
    expect(host.started).toHaveLength(0);
  });
});
