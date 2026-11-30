import type { ServerResponse } from "node:http";

export function responseFinished(env: unknown): Promise<boolean> | undefined {
  // @hono/node-server supplies the actual ServerResponse in production and dev.
  // An in-process Fetch caller has no socket; the engine defers to the next turn.
  const outgoing = (env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (!outgoing) return undefined;
  if (outgoing.writableFinished || outgoing.destroyed) return Promise.resolve(outgoing.writableFinished);
  return new Promise<boolean>((resolve) => {
    const done = () => {
      outgoing.off("finish", done);
      outgoing.off("close", done);
      resolve(outgoing.writableFinished);
    };
    outgoing.once("finish", done);
    outgoing.once("close", done);
  });
}
