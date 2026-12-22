import type { Hono } from "hono";
import type { OutboundWebhookDispatcher } from "../../domain/outbound-webhooks.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import { readStrictBody, requireHuman, type AppEnv } from "./context.js";

export function mountHumanOutboundWebhooksApi(
  app: Hono<AppEnv>,
  opts: { store: FolioStore; outboundWebhooks: OutboundWebhookDispatcher },
): void {
  app.get("/api/outbound-webhooks", (c) => {
    requireHuman(c, opts.store);
    return c.json(opts.outboundWebhooks.listWebhooks());
  });

  app.post("/api/outbound-webhooks", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const result = opts.outboundWebhooks.createWebhook(body);
    return c.json(result, 201);
  });

  app.patch("/api/outbound-webhooks/:id", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const result = opts.outboundWebhooks.updateWebhook(c.req.param("id"), body);
    return c.json(result);
  });

  app.delete("/api/outbound-webhooks/:id", (c) => {
    requireHuman(c, opts.store);
    opts.outboundWebhooks.deleteWebhook(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/outbound-webhooks/:id/test", async (c) => {
    requireHuman(c, opts.store);
    const delivery = await opts.outboundWebhooks.sendTestDelivery(c.req.param("id"));
    return c.json({ delivery });
  });

  app.get("/api/outbound-webhooks/:id/deliveries", (c) => {
    requireHuman(c, opts.store);
    const rawLimit = c.req.query("limit");
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = /^\d+$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw httpError(400, "bad_field", "outbound_webhook.deliveries_limit");
      }
      limit = parsed;
    }
    const deliveries = opts.outboundWebhooks.listDeliveries(c.req.param("id"), limit);
    return c.json({ deliveries });
  });
}
