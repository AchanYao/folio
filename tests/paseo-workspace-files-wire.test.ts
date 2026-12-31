import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  CheckoutStatusRequestSchema,
  FileExplorerRequestSchema,
  FileWriteRequestSchema,
  SubscribeCheckoutDiffRequestSchema,
} from "@getpaseo/protocol/messages";
import { getDaemonAccess } from "../server/paseo/daemon-registry.js";
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";

const sessions: DeskSession[] = [];

afterEach(async () => {
  while (sessions.length) {
    const s = sessions.shift();
    if (s) await s.close().catch(() => undefined);
  }
});

async function startWorkspaceFilesDaemon() {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const env = JSON.parse(String(raw)) as Record<string, unknown>;
      if (env.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "status", payload: { status: "server_info", protocolVersion: 1, serverId: "srv_files", features: {} } },
        }));
        return;
      }
      if (env.type === "ping") {
        const p = (env.payload ?? {}) as { requestId?: string };
        socket.send(JSON.stringify({ type: "pong", payload: { requestId: p.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() } }));
        return;
      }
      if (env.type !== "session" || !env.message || typeof env.message !== "object") return;
      const msg = env.message as Record<string, unknown>;
      inbound.push(msg);
      const body = (msg.payload && typeof msg.payload === "object" ? msg.payload : msg) as Record<string, unknown>;
      const requestId = typeof body.requestId === "string" ? body.requestId : "req";
      const reply = (type: string, payload: Record<string, unknown>) => {
        setTimeout(() => socket.send(JSON.stringify({ type: "session", message: { type, payload } })), 10);
      };
      if (msg.type === "ping") return;

      if (msg.type === "file_explorer_request" && body.mode === "list") {
        reply("file_explorer_response", {
          cwd: String(body.cwd),
          path: String(body.path ?? "."),
          mode: "list",
          requestId,
          directory: {
            path: String(body.path ?? "."),
            entries: [
              { name: "src", path: "src", kind: "directory", size: 0, modifiedAt: "2026-12-31T00:00:00.000Z" },
              { name: "README.md", path: "README.md", kind: "file", size: 5, modifiedAt: "2026-12-31T00:00:00.000Z" },
            ],
          },
          file: null,
          error: null,
        });
        return;
      }
      if (msg.type === "file_explorer_request" && body.mode === "file") {
        reply("file_explorer_response", {
          cwd: String(body.cwd),
          path: String(body.path ?? ""),
          mode: "file",
          requestId,
          directory: null,
          file: {
            path: String(body.path ?? ""),
            kind: "text",
            encoding: "utf-8",
            content: "hello",
            mimeType: "text/plain",
            size: 5,
            modifiedAt: "2026-12-31T00:00:00.000Z",
            revision: "rev_wire_1",
          },
          error: null,
        });
        return;
      }
      if (msg.type === "fs.file.write.request") {
        reply("fs.file.write.response", {
          requestId,
          result: {
            status: "written",
            modifiedAt: "2026-12-31T00:01:00.000Z",
            size: 9,
            revision: "rev_wire_2",
          },
        });
        return;
      }
      if (msg.type === "checkout_status_request") {
        reply("checkout_status_response", {
          cwd: String(body.cwd),
          error: null,
          requestId,
          isGit: true,
          isPaseoOwnedWorktree: true,
          repoRoot: String(body.cwd),
          mainRepoRoot: "/repo",
          currentBranch: "feat/wire",
          isDirty: true,
          baseRef: "main",
          aheadBehind: { ahead: 1, behind: 0 },
          aheadOfOrigin: 1,
          behindOfOrigin: 0,
          hasRemote: true,
          remoteUrl: null,
          worktreeRelativeCwd: "",
        });
        return;
      }
      if (msg.type === "checkout.diff.get.request" || msg.type === "subscribe_checkout_diff_request") {
        const isSub = msg.type === "subscribe_checkout_diff_request";
        reply(isSub ? "subscribe_checkout_diff_response" : "checkout.diff.get.response", {
          ...(isSub ? { subscriptionId: String(body.subscriptionId ?? "sub_1") } : {}),
          cwd: String(body.cwd),
          requestId,
          error: null,
          diffTooLarge: false,
          files: [
            {
              path: "README.md",
              isNew: false,
              isDeleted: false,
              additions: 1,
              deletions: 0,
              status: "ok",
              hunks: [
                {
                  oldStart: 1,
                  oldCount: 0,
                  newStart: 1,
                  newCount: 1,
                  lines: [{ type: "add", content: "hello" }],
                },
              ],
            },
          ],
        });
        return;
      }
      if (msg.type === "unsubscribe_checkout_diff_request") {
        return;
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const addr = http.address();
  if (!addr || typeof addr === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${addr.port}/ws`,
    inbound,
    close: async () => {
      wss.close();
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}

describe("Paseo SDK 0.22.4 workspace files & read-only git wire contract", () => {
  it("exposes exactly the 5 read/write file & git diff RPCs without commit/push/merge/discard", async () => {
    const daemon = await startWorkspaceFilesDaemon();
    const session = openLiveSession({ url: daemon.url, clientId: "folio-wire-test", connectTimeoutMs: 3000, reconnect: false });
    sessions.push(session);
    try {
      await session.connect();
      const access = getDaemonAccess(session);
      expect(access).toBeTruthy();

      // D1=o2: Commit/push/pull/merge/discard RPCs must NOT be exposed on DaemonControlAccess
      expect("checkoutCommit" in (access as object)).toBe(false);
      expect("checkoutPush" in (access as object)).toBe(false);
      expect("checkoutPull" in (access as object)).toBe(false);
      expect("checkoutMerge" in (access as object)).toBe(false);
      expect("checkoutDiscardChanges" in (access as object)).toBe(false);

      const dir = await access!.listDirectory!("/repo/wt1", ".");
      expect(dir.entries).toHaveLength(2);
      FileExplorerRequestSchema.parse(daemon.inbound.find((m) => m.type === "file_explorer_request" && m.mode === "list"));

      const file = await access!.readFile!("/repo/wt1", "README.md", undefined, 512 * 1024);
      expect(file.kind).toBe("text");
      expect(file.revision).toBe("rev_wire_1");
      expect(new TextDecoder().decode(file.bytes)).toBe("hello");
      const readReq = FileExplorerRequestSchema.parse(daemon.inbound.find((m) => m.type === "file_explorer_request" && m.mode === "file"));
      expect(readReq.maxBytes).toBe(512 * 1024);

      const written = await access!.writeFile!({
        cwd: "/repo/wt1",
        path: "README.md",
        content: "hello 2\n",
        contentEncoding: "utf-8",
        expectedModifiedAt: "2026-12-31T00:00:00.000Z",
        expectedRevision: "rev_wire_1",
      });
      expect(written).toMatchObject({ status: "written", revision: "rev_wire_2" });
      const writeReq = FileWriteRequestSchema.parse(daemon.inbound.find((m) => m.type === "fs.file.write.request"));
      expect(writeReq).toMatchObject({
        cwd: "/repo/wt1",
        path: "README.md",
        expectedRevision: "rev_wire_1",
      });

      const status = await access!.getCheckoutStatus!("/repo/wt1");
      expect(status.isGit).toBe(true);
      CheckoutStatusRequestSchema.parse(daemon.inbound.find((m) => m.type === "checkout_status_request"));

      const diff = await access!.getCheckoutDiff!("/repo/wt1", { mode: "uncommitted", ignoreWhitespace: false });
      expect(diff.files).toHaveLength(1);
      SubscribeCheckoutDiffRequestSchema.parse(daemon.inbound.find((m) => m.type === "subscribe_checkout_diff_request"));
    } finally {
      await session.close();
      await daemon.close();
    }
  });
});
