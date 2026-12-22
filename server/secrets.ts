import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

type Entry = { password?: string; daemonPublicKeyB64?: string };
type EventEntry = { webhookSecret?: string };
type OutboundWebhookEntry = { url?: string; signingSecret?: string };
type Shape = {
  connections: Record<string, Entry>;
  eventSources: Record<string, EventEntry>;
  outboundWebhooks: Record<string, OutboundWebhookEntry>;
};

export class ConnectionSecrets {
  private data: Shape = { connections: {}, eventSources: {}, outboundWebhooks: {} };

  constructor(private file: string) {
    this.data = this.load();
  }

  has(id: string): boolean {
    return Boolean(this.data.connections[id]?.password);
  }

  get(id: string): string | undefined {
    const value = this.data.connections[id]?.password;
    return value ? value : undefined;
  }

  getDaemonKey(id: string): string | undefined {
    const value = this.data.connections[id]?.daemonPublicKeyB64;
    return value ? value : undefined;
  }

  set(id: string, password: string | null): void {
    const current = { ...this.data.connections[id] };
    if (password) current.password = password;
    else delete current.password;
    this.write(id, current);
  }

  setDaemonKey(id: string, key: string | null): void {
    const current = { ...this.data.connections[id] };
    if (key) current.daemonPublicKeyB64 = key;
    else delete current.daemonPublicKeyB64;
    this.write(id, current);
  }

  delete(id: string): void {
    if (!(id in this.data.connections)) return;
    const connections = { ...this.data.connections };
    delete connections[id];
    this.commit({ ...this.data, connections });
  }

  hasEventSecret(id: string): boolean {
    return Boolean(this.data.eventSources[id]?.webhookSecret);
  }

  getEventSecret(id: string): string | undefined {
    const value = this.data.eventSources[id]?.webhookSecret;
    return value ? value : undefined;
  }

  setEventSecret(id: string, secret: string | null): void {
    const eventSources = { ...this.data.eventSources };
    if (!secret) delete eventSources[id];
    else eventSources[id] = { webhookSecret: secret };
    this.commit({ ...this.data, eventSources });
  }

  hasOutboundWebhookSecret(id: string): boolean {
    return Boolean(this.data.outboundWebhooks[id]?.signingSecret);
  }

  getOutboundWebhookUrl(id: string): string | undefined {
    const value = this.data.outboundWebhooks[id]?.url;
    return value ? value : undefined;
  }

  getOutboundWebhookSigningSecret(id: string): string | undefined {
    const value = this.data.outboundWebhooks[id]?.signingSecret;
    return value ? value : undefined;
  }

  setOutboundWebhook(id: string, patch: { url?: string | null; signingSecret?: string | null }): void {
    const current: OutboundWebhookEntry = { ...this.data.outboundWebhooks[id] };
    if (patch.url !== undefined) {
      if (patch.url) current.url = patch.url;
      else delete current.url;
    }
    if (patch.signingSecret !== undefined) {
      if (patch.signingSecret) current.signingSecret = patch.signingSecret;
      else delete current.signingSecret;
    }
    const outboundWebhooks = { ...this.data.outboundWebhooks };
    if (!current.url && !current.signingSecret) delete outboundWebhooks[id];
    else outboundWebhooks[id] = current;
    this.commit({ ...this.data, outboundWebhooks });
  }

  deleteOutboundWebhook(id: string): void {
    if (!(id in this.data.outboundWebhooks)) return;
    const outboundWebhooks = { ...this.data.outboundWebhooks };
    delete outboundWebhooks[id];
    this.commit({ ...this.data, outboundWebhooks });
  }

  allValues(): string[] {
    const values: string[] = [];
    for (const entry of Object.values(this.data.connections)) {
      if (entry.password) values.push(entry.password);
      if (entry.daemonPublicKeyB64) values.push(entry.daemonPublicKeyB64);
    }
    for (const entry of Object.values(this.data.eventSources)) {
      if (entry.webhookSecret) values.push(entry.webhookSecret);
    }
    for (const entry of Object.values(this.data.outboundWebhooks)) {
      if (entry.url) values.push(entry.url);
      if (entry.signingSecret) values.push(entry.signingSecret);
    }
    return values;
  }

  private write(id: string, entry: Entry): void {
    const connections = { ...this.data.connections };
    if (!entry.password && !entry.daemonPublicKeyB64) delete connections[id];
    else connections[id] = entry;
    this.commit({ ...this.data, connections });
  }

  private commit(nextData: Shape): void {
    this.save(nextData);
    this.data = nextData;
  }

  private load(): Shape {
    const empty = (): Shape => ({ connections: {}, eventSources: {}, outboundWebhooks: {} });
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Shape>;
      if (!parsed || typeof parsed !== "object" || !parsed.connections) return empty();
      const connections: Record<string, Entry> = {};
      for (const [id, entry] of Object.entries(parsed.connections)) {
        if (!entry || typeof entry !== "object") continue;
        const next: Entry = {};
        if (typeof entry.password === "string" && entry.password) next.password = entry.password;
        if (typeof entry.daemonPublicKeyB64 === "string" && entry.daemonPublicKeyB64) {
          next.daemonPublicKeyB64 = entry.daemonPublicKeyB64;
        }
        if (next.password || next.daemonPublicKeyB64) connections[id] = next;
      }
      const eventSources: Record<string, EventEntry> = {};
      const rawSources = parsed.eventSources;
      if (rawSources && typeof rawSources === "object") {
        for (const [id, entry] of Object.entries(rawSources)) {
          if (!entry || typeof entry !== "object") continue;
          if (typeof entry.webhookSecret === "string" && entry.webhookSecret) {
            eventSources[id] = { webhookSecret: entry.webhookSecret };
          }
        }
      }
      const outboundWebhooks: Record<string, OutboundWebhookEntry> = {};
      const rawOutbound = parsed.outboundWebhooks;
      if (rawOutbound && typeof rawOutbound === "object") {
        for (const [id, entry] of Object.entries(rawOutbound)) {
          if (!entry || typeof entry !== "object") continue;
          const next: OutboundWebhookEntry = {};
          if (typeof entry.url === "string" && entry.url) next.url = entry.url;
          if (typeof entry.signingSecret === "string" && entry.signingSecret) next.signingSecret = entry.signingSecret;
          if (next.url || next.signingSecret) outboundWebhooks[id] = next;
        }
      }
      return { connections, eventSources, outboundWebhooks };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return empty();
      const bak = `${this.file}.bak`;
      try {
        renameSync(this.file, bak);
      } catch {
        /* keep going with an empty secret file */
      }
      console.error("[folio] secrets 文件无法解析，已移到 secrets.json.bak。密码和中继钥匙需要重新填写。");
      return empty();
    }
  }

  private save(nextData: Shape = this.data): void {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(nextData), { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* Windows or restricted FS; file remains gitignored. */
      }
      renameSync(tmp, this.file);
      try {
        chmodSync(this.file, 0o600);
      } catch {
        /* Windows or restricted FS; file remains gitignored. */
      }
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore cleanup errors */
      }
      throw error;
    }
  }
}
