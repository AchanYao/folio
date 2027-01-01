import type { Hono } from "hono";
import { readJsonObject } from "../../http-body.js";
import type { DictationManager } from "../../paseo/dictation.js";
import { requirePaseoConnection } from "./connection-guards.js";
import { requireHumanSession, type AppEnv, type FolioAppOptions } from "./context.js";

const SMALL_BODY_LIMIT = 4 * 1024;
const CHUNK_BODY_LIMIT = 256 * 1024;

type DictationApiOptions = Pick<FolioAppOptions, "store">;

export function mountHumanDictationApi(
  app: Hono<AppEnv>,
  opts: DictationApiOptions,
  dictation: DictationManager,
): void {
  app.post("/api/connections/:id/dictation/start", async (c) => {
    const human = requireHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, SMALL_BODY_LIMIT, undefined, true);
    const result = await dictation.start({
      sessionId: human.sessionId,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      format: body.format,
    });
    return c.json(result, 201);
  });

  app.post("/api/connections/:id/dictation/:dictationId/chunks", async (c) => {
    const human = requireHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, CHUNK_BODY_LIMIT);
    const result = await dictation.sendChunk({
      sessionId: human.sessionId,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      dictationId: c.req.param("dictationId").trim(),
      seq: body.seq,
      audio: body.audio,
      format: body.format,
    });
    return c.json(result, 200);
  });

  app.post("/api/connections/:id/dictation/:dictationId/finish", async (c) => {
    const human = requireHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, SMALL_BODY_LIMIT);
    const result = await dictation.finish({
      sessionId: human.sessionId,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      dictationId: c.req.param("dictationId").trim(),
      finalSeq: body.finalSeq,
    });
    return c.json(result, 200);
  });

  app.post("/api/connections/:id/dictation/:dictationId/cancel", async (c) => {
    const human = requireHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    await readJsonObject(c.req.raw, SMALL_BODY_LIMIT, undefined, true);
    const result = dictation.cancel({
      sessionId: human.sessionId,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      dictationId: c.req.param("dictationId").trim(),
    });
    return c.json(result, 200);
  });
}
