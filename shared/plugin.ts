import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const FOLIO_PLUGIN_ID = "folio";

export const folioSettings = defineSettings({
  id: "folio",
  scope: "host",
  version: 1,
  schema: z.object({
    dataDir: z.string().default(""),
    port: z.number().int().min(1).max(65535).default(47321),
    browserUrl: z.string().default(""),
  }),
});

export type FolioSettingsValues = z.infer<typeof folioSettings.schema>;

export const folioStatusRpc = defineRpc({
  name: "folio.status",
  input: z.object({}),
  output: z.object({
    state: z.enum(["starting", "running", "error"]),
    url: z.string(),
    dataDir: z.string(),
    credentialFile: z.string(),
    message: z.string(),
  }),
});