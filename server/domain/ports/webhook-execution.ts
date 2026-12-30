export type WebhookBoundConfig = {
  url: string;
  signingSecret: string;
  customHeaders: Readonly<Record<string, string>>;
  configGeneration: number;
  payloadTemplate: Record<string, unknown> | null;
};
