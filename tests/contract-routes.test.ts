import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import { cleanup, FakeSession } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("route contract", () => {
  it("snapshots every human and agent method and path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-contract-routes-"));
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: root },
      { opener: () => new FakeSession(), serveClient: false },
    );
    opened.push({ root, close: () => desk.close() });

    const lines = desk.app.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path}`);
    expect(new Set(lines).size).toBe(lines.length);
    const human = lines.filter((line) => !routePath(line).startsWith("/api/agent/")).sort(byCodePoint);
    const agent = lines.filter((line) => routePath(line).startsWith("/api/agent/")).sort(byCodePoint);
    expect(human).toContain("GET /health");
    expect(human.some((line) => routePath(line) === "/api/hooks/events/:sourceId")).toBe(true);
    expect(agent).toContain("POST /api/agent/v1/mcp");
    expect({ human, agent }).toMatchSnapshot();
  });
});

function routePath(line: string): string {
  return line.slice(line.indexOf(" ") + 1);
}

function byCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
