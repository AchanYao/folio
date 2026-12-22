import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { assertStartupRuntime } from "../server/config.js";
import { parseOutboundWebhookAllowedOrigins } from "../server/outbound-webhook-origins.js";
import {
  classifyIpAddress,
  createOutboundWebhookSender,
  signOutboundWebhookBody,
  validateOutboundWebhookUrl,
  type OutboundWebhookSecurityPolicy,
} from "../server/outbound-webhook-sender.js";

const DEFAULT_POLICY: OutboundWebhookSecurityPolicy = {
  allowedOrigins: [],
  selfPorts: [47321, 47322],
  selfAgentBaseUrl: "https://folio.internal.example",
  selfAllowedHosts: ["folio.example.com"],
};

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ port: number; origin: string; url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/hook/path?token=demo`,
  };
}

describe("outbound webhook SSRF policy & sender", () => {
  it("classifies public, private, and unconditionally blocked IPv4/IPv6 ranges", () => {
    expect(classifyIpAddress("93.184.216.34")).toBe("public");
    expect(classifyIpAddress("1.1.1.1")).toBe("public");
    expect(classifyIpAddress("2606:4700:4700::1111")).toBe("public");

    for (const ip of [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "100.64.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.50",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "100::1",
      "2001:db8::1",
    ]) {
      expect(classifyIpAddress(ip), ip).toBe("private");
    }

    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "169.254.169.254",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::10.0.0.1",
      "64:ff9b:1::1",
      "2002:7f00:0001::1",
      "2001::1",
    ]) {
      expect(classifyIpAddress(ip), ip).toBe("unconditional_block");
    }
  });

  it("enforces static URL validation, default HTTPS-only, metadata bans, and anti-self-loop", () => {
    const ok = validateOutboundWebhookUrl("https://hooks.example.com/v1/notify?key=abc", DEFAULT_POLICY);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.urlOrigin).toBe("https://hooks.example.com");
      expect(ok.hasUrlPathOrQuery).toBe(true);
    }

    const rootOnly = validateOutboundWebhookUrl("https://hooks.example.com/", DEFAULT_POLICY);
    expect(rootOnly.ok).toBe(true);
    if (rootOnly.ok) {
      expect(rootOnly.urlOrigin).toBe("https://hooks.example.com");
      expect(rootOnly.hasUrlPathOrQuery).toBe(false);
    }

    const rejected: string[] = [
      "http://hooks.example.com/hook",
      "https://user:pass@hooks.example.com/hook",
      "https://@hooks.example.com/hook",
      "https://hooks.example.com/hook#frag",
      "https://hooks.example.com/hook\nline",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://printer.local/hook",
      "https://svc.internal/hook",
      "https://10.0.0.1/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://100.64.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[64:ff9b::10.0.0.1]/hook",
      "https://[fd00:ec2::254]/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://metadata.goog/computeMetadata/v1/",
    ];
    for (const url of rejected) {
      const result = validateOutboundWebhookUrl(url, DEFAULT_POLICY);
      expect(result.ok, url).toBe(false);
    }

    // Anti-self-loop checks even when allowlisted.
    const selfAllowPolicy: OutboundWebhookSecurityPolicy = {
      ...DEFAULT_POLICY,
      allowedOrigins: parseOutboundWebhookAllowedOrigins("http://127.0.0.1:47321,http://127.0.0.1:47322,https://folio.example.com"),
    };
    for (const selfUrl of [
      "http://127.0.0.1:47321/api/events",
      "http://127.0.0.1:47322/metrics",
      "https://folio.internal.example/api/hooks",
      "https://folio.example.com/api/hooks",
    ]) {
      const result = validateOutboundWebhookUrl(selfUrl, selfAllowPolicy);
      expect(result.ok, selfUrl).toBe(false);
      if (!result.ok) expect(result.code).toBe("self_loop");
    }
  });

  it("validates FOLIO_WEBHOOK_ALLOWED_ORIGINS strictly and fails fast on startup", () => {
    const parsed = parseOutboundWebhookAllowedOrigins("http://127.0.0.1:8787, https://192.168.1.50:8443");
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ protocol: "http:", hostname: "127.0.0.1", port: 8787 });

    const policy: OutboundWebhookSecurityPolicy = { ...DEFAULT_POLICY, allowedOrigins: parsed };
    expect(validateOutboundWebhookUrl("http://127.0.0.1:8787/relay/feishu", policy).ok).toBe(true);
    expect(validateOutboundWebhookUrl("http://127.0.0.1:8788/relay/feishu", policy).ok).toBe(false);
    expect(validateOutboundWebhookUrl("https://127.0.0.1:8787/relay/feishu", policy).ok).toBe(false);

    // Cloud metadata remains unconditionally blocked even if allowlisted.
    const metadataPolicy: OutboundWebhookSecurityPolicy = {
      ...DEFAULT_POLICY,
      allowedOrigins: parseOutboundWebhookAllowedOrigins("http://169.254.169.254:80,http://metadata.google.internal:80"),
    };
    expect(validateOutboundWebhookUrl("http://169.254.169.254/latest/meta-data/", metadataPolicy).ok).toBe(false);
    expect(validateOutboundWebhookUrl("http://metadata.google.internal/computeMetadata/v1/", metadataPolicy).ok).toBe(false);

    for (const bad of [
      "*",
      "http://*:8787",
      "127.0.0.1:8787",
      "http://127.0.0.1:8787/path",
      "http://127.0.0.1:8787?a=1",
      "http://127.0.0.1:8787#hash",
      "http://user:pass@127.0.0.1:8787",
      "http://127.0.0.1:8787,,http://n8n:5678",
      "ftp://127.0.0.1:21",
      "http://0x7f000001..:8787",
      "http://0177.0.0.1.:8787",
      "http://127.0.0.1.:8787",
      "http://127.0.0.1:8787\\",
    ]) {
      expect(() => parseOutboundWebhookAllowedOrigins(bad), bad).toThrow();
      expect(() => assertStartupRuntime({ FOLIO_WEBHOOK_ALLOWED_ORIGINS: bad }), bad).toThrow();
    }

    // Reject obfuscated multi-dot / trailing-dot IP literals and malformed authorities at stage 1.
    for (const malformed of [
      "https://0251.0376.0251.0376../hook",
      "https://0x7f000001../hook",
      "https://0x7f000001./hook",
      "https://0177.0.0.1../hook",
      "https://0177.0.0.1./hook",
      "https://127.1../hook",
      "https://127.1./hook",
      "https://127.0.0.1./hook",
      "https:///@example.com/hook",
      "https:example.com/hook",
      "https://example.com\\foo",
      "https://..example.com/hook",
    ]) {
      const res = validateOutboundWebhookUrl(malformed, DEFAULT_POLICY);
      expect(res.ok, malformed).toBe(false);
    }

    // Self-loop covers http:80 and explicit port on selfAllowedHosts as well as registered ports.
    const selfHostPolicy: OutboundWebhookSecurityPolicy = {
      allowedOrigins: parseOutboundWebhookAllowedOrigins("http://folio.example.com:80,https://folio.example.com:8443,http://127.0.0.1:49999"),
      selfPorts: [49999],
      selfAgentBaseUrl: "",
      selfAllowedHosts: ["folio.example.com", "folio.example.com:8443"],
    };
    for (const selfUrl of [
      "http://folio.example.com/api/events",
      "https://folio.example.com:8443/api/events",
      "http://127.0.0.1:49999/api/events",
    ]) {
      const res = validateOutboundWebhookUrl(selfUrl, selfHostPolicy);
      expect(res.ok, selfUrl).toBe(false);
      if (!res.ok) expect(res.code).toBe("self_loop");
    }
  });

  it("pins DNS lookup IP, verifies HMAC signature headers, blocks rebinding/redirects, and caps body reads", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenBody = "";
    const srv = await startLocalServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        if (req.url?.startsWith("/redirect")) {
          res.writeHead(302, { Location: "https://hooks.example.com/next" });
          res.end("moved");
          return;
        }
        if (req.url?.startsWith("/slow")) {
          setTimeout(() => {
            res.writeHead(200);
            res.end("late");
          }, 500);
          return;
        }
        if (req.url?.startsWith("/large")) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("X".repeat(32_768));
          return;
        }
        if (req.url?.startsWith("/abrupt")) {
          res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "1000" });
          res.write("partial");
          setTimeout(() => req.socket.destroy(), 20);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
    });

    const allowPolicy: OutboundWebhookSecurityPolicy = {
      ...DEFAULT_POLICY,
      allowedOrigins: parseOutboundWebhookAllowedOrigins(`http://relay.local:${srv.port}`),
    };
    const secret = ["whs", "test", "signing", "secret", "123456"].join("_");
    const bodyBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, eventType: "webhook.test" }), "utf8");

    // 1. DNS pinned to 127.0.0.1 with original Host preserved.
    const sender = createOutboundWebhookSender({
      policy: allowPolicy,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      timeoutMs: 2_000,
    });
    const ok = await sender({
      url: `http://relay.local:${srv.port}/ok`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_pinned_1",
      timestampSeconds: 1734768000,
      bodyBytes,
    });
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe(200);
    expect(seenHeaders.host).toBe(`relay.local:${srv.port}`);
    expect(seenHeaders["x-folio-event"]).toBe("webhook.test");
    expect(seenHeaders["x-folio-delivery"]).toBe("whd_pinned_1");
    expect(seenHeaders["x-folio-timestamp"]).toBe("1734768000");
    expect(seenHeaders["x-folio-signature-256"]).toBe(signOutboundWebhookBody(secret, bodyBytes));
    expect(seenBody).toBe(bodyBytes.toString("utf8"));

    // 2. DNS rebinding: if ANY resolved address is disallowed (e.g. metadata IP), block immediately.
    const rebindSender = createOutboundWebhookSender({
      policy: allowPolicy,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    const blocked = await rebindSender({
      url: `http://relay.local:${srv.port}/ok`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_rebind_1",
      timestampSeconds: 1734768000,
      bodyBytes,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.retryable).toBe(false);
    expect(blocked.errorSummary).toBe("Blocked target address");

    // 3. 3xx redirects are blocked and non-retryable.
    const redir = await sender({
      url: `http://relay.local:${srv.port}/redirect`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_redir_1",
      timestampSeconds: 1734768000,
      bodyBytes,
    });
    expect(redir.ok).toBe(false);
    expect(redir.retryable).toBe(false);
    expect(redir.status).toBe(302);
    expect(redir.errorSummary).toBe("Redirect blocked");

    // 4. Large response body (> 4 KiB) settles cleanly without hanging or leaking body text.
    const large = await sender({
      url: `http://relay.local:${srv.port}/large`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_large_1",
      timestampSeconds: 1734768000,
      bodyBytes,
    });
    expect(large.ok).toBe(true);
    expect(large.status).toBe(200);

    // 5. Abrupt mid-response socket destroy settles cleanly as retryable instead of hanging.
    const abrupt = await sender({
      url: `http://relay.local:${srv.port}/abrupt`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_abrupt_1",
      timestampSeconds: 1734768000,
      bodyBytes,
    });
    expect(abrupt.ok).toBe(false);
    expect(abrupt.retryable).toBe(true);

    // 6. Wall-clock timeout returns retryable Request timed out.
    const timeoutResult = await sender({
      url: `http://relay.local:${srv.port}/slow`,
      signingSecret: secret,
      eventType: "webhook.test",
      deliveryId: "whd_slow_1",
      timestampSeconds: 1734768000,
      bodyBytes,
      timeoutMs: 80,
    });
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.retryable).toBe(true);
    expect(timeoutResult.errorSummary).toBe("Request timed out");
  });
});
