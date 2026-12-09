import { closeSync, readSync, writeSync, openSync } from "node:fs";
import { isatty } from "node:tty";

export type TerminalAnswer =
  | { kind: "line"; text: string }
  | { kind: "eof" }
  | { kind: "interrupt" }
  | { kind: "unavailable" };

export type PaseoTerminal = { ask(prompt: string): TerminalAnswer };

export type PaseoLock = { inTransaction: boolean; exec(source: string): unknown };

export type PaseoSetupState =
  | { state: "skipped" }
  | { state: "present" }
  | { state: "declined" }
  | { state: "no-terminal" }
  | { state: "installed-cli"; npmBin?: string };

export const INSTALL_PROMPT = "[folio] Paseo was not found. Install the official CLI with `npm install -g @getpaseo/cli`? [y/N] ";

export class PaseoPromptInterrupted extends Error {
  constructor() {
    super("paseo-install: Installation was cancelled.");
    this.name = "PaseoPromptInterrupted";
  }
}

const SECRET_ENV = /^(?:PSModulePath|FOLIO_TOKEN|DESK_TOKEN|PASEO_LOCAL_CREDENTIAL)$/i;

export function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const name = Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  return name ? env[name] : undefined;
}

export function sanitizeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV.test(key) || /PASEO_PASSWORD/i.test(key)) continue;
    child[key] = value;
  }
  return child;
}

export function nodeSupportsPaseoCli(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return major === 24 || major >= 26 || (major === 22 && minor >= 16);
}

export function isYes(text: string): boolean {
  const value = text.trim().toLowerCase();
  return value === "y" || value === "yes";
}

export function explainPaseoFailure(phase: "paseo-detect" | "paseo-install", error: unknown): Error {
  if (isBusy(error)) {
    return new Error("paseo-detect: Another Folio installer is checking Paseo. Wait for it to finish and retry.", { cause: error });
  }
  if (phase === "paseo-install") {
    return new Error("paseo-install: Could not install @getpaseo/cli. Use Node.js 22.16+ on 22.x, 24.x, or 26+; check npm network and permissions, then install manually if missing.");
  }
  return new Error("paseo-detect: Could not confirm that Paseo is missing; nothing was installed. Check Paseo Desktop, the npm global prefix, and PASEO_HOME, or retry with FOLIO_SKIP_PASEO_SETUP=1.");
}

export function continueIfAbsent(options: {
  env: NodeJS.ProcessEnv;
  terminal: PaseoTerminal;
  lock: PaseoLock;
  detect: () => "present" | "absent";
  install: () => { npmBin?: string };
}): Exclude<PaseoSetupState, { state: "skipped" }> {
  if (options.detect() === "present") return { state: "present" };
  if (envValue(options.env, "FOLIO_INSTALL_PASEO") === "1") return installed(options.install());
  if (options.lock.inTransaction) options.lock.exec("COMMIT");
  const answer = options.terminal.ask(INSTALL_PROMPT);
  if (answer.kind === "interrupt") throw new PaseoPromptInterrupted();
  if (answer.kind === "unavailable") return { state: "no-terminal" };
  if (answer.kind !== "line" || !isYes(answer.text)) return { state: "declined" };
  options.lock.exec("BEGIN EXCLUSIVE");
  if (options.detect() === "present") return { state: "present" };
  return installed(options.install());
}

export function unixControlTerminal(): PaseoTerminal {
  return { ask: (prompt) => askDescriptors(prompt, openUnixConsole, true) };
}

export function windowsControlTerminal(): PaseoTerminal {
  return { ask: (prompt) => process.platform === "win32" ? askDescriptors(prompt, openWindowsConsole, false) : { kind: "unavailable" } };
}

function installed(created: { npmBin?: string }): PaseoSetupState & { state: "installed-cli" } {
  return created.npmBin ? { state: "installed-cli", npmBin: created.npmBin } : { state: "installed-cli" };
}

function isBusy(error: unknown): boolean {
  return errorCode(error) === "SQLITE_BUSY";
}

type Descriptors = { input: number; output: number };

function openUnixConsole(): Descriptors {
  const fd = openSync("/dev/tty", "r+");
  return { input: fd, output: fd };
}

function openWindowsConsole(): Descriptors {
  return { input: openSync("\\\\.\\CONIN$", "r"), output: openSync("\\\\.\\CONOUT$", "w") };
}

function askDescriptors(prompt: string, open: () => Descriptors, requireTty: boolean): TerminalAnswer {
  let fds: Descriptors;
  try {
    fds = open();
  } catch {
    return { kind: "unavailable" };
  }
  if (requireTty && !isatty(fds.input)) {
    closeQuiet(fds.input);
    if (fds.output !== fds.input) closeQuiet(fds.output);
    return { kind: "unavailable" };
  }
  return readAnswer(fds, prompt);
}

function readAnswer(fds: Descriptors, prompt: string): TerminalAnswer {
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    closeQuiet(fds.input);
    if (fds.output !== fds.input) closeQuiet(fds.output);
  };
  try {
    try {
      writeSync(fds.output, prompt);
    } catch {
      return { kind: "unavailable" };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= 256) {
      const buf = Buffer.alloc(64);
      let size = 0;
      try {
        size = readSync(fds.input, buf, 0, buf.length, null);
      } catch (error) {
        // Ctrl+C uses the default signal action (exit 130). EINTR is the same
        // interrupt if the runtime surfaces it instead of killing the process.
        if (errorCode(error) === "EINTR") return { kind: "interrupt" };
        throw error;
      }
      if (size === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, size)));
      total += size;
      if (chunks.some((chunk) => chunk.includes(0x0a))) break;
    }
    if (total === 0) return { kind: "eof" };
    const text = Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
    return { kind: "line", text };
  } finally {
    closeAll();
  }
}

function closeQuiet(fd: number) {
  try {
    closeSync(fd);
  } catch {
    // The interrupt handler may already have closed the console.
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
