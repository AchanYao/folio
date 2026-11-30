import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

type Entry = { password?: string; daemonPublicKeyB64?: string };
type EventEntry = { webhookSecret?: string };
type Shape = { connections: Record<string, Entry>; eventSources: Record<string, EventEntry> };

export class ConnectionSecrets {
  private data: Shape = { connections: {}, eventSources: {} };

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
    delete this.data.connections[id];
    this.save();
  }

  hasEventSecret(id: string): boolean {
    return Boolean(this.data.eventSources[id]?.webhookSecret);
  }

  getEventSecret(id: string): string | undefined {
    const value = this.data.eventSources[id]?.webhookSecret;
    return value ? value : undefined;
  }

  setEventSecret(id: string, secret: string | null): void {
    if (!secret) delete this.data.eventSources[id];
    else this.data.eventSources[id] = { webhookSecret: secret };
    this.save();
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
    return values;
  }

  private write(id: string, entry: Entry): void {
    if (!entry.password && !entry.daemonPublicKeyB64) delete this.data.connections[id];
    else this.data.connections[id] = entry;
    this.save();
  }

  private load(): Shape {
    const empty = (): Shape => ({ connections: {}, eventSources: {} });
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Shape;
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
      return { connections, eventSources };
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

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data), { mode: 0o600 });
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows or restricted FS; file remains gitignored. */
    }
  }
}
