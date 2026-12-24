export type InboundDefaultAction = "create_or_update" | "comment_only" | "ignore";

export type DerivedMeta = Record<string, string | number | boolean>;

export type NormalizedInboundEvent = {
  externalKey: string;
  deliveryId: string | null;
  eventType: string;
  title: string;
  body: string;
  externalUrl: string;
  author: string;
  labels: string[];
  projectId?: string;
  templateId?: string;
  autoStart?: boolean;
  priority?: string;
  defaultAction?: InboundDefaultAction;
  derivedMeta?: DerivedMeta;
  payload: unknown;
};

export type AcknowledgedInboundEvent = {
  acknowledged: true;
  eventType: "webhook.ping";
  externalKey: string;
  deliveryId: string | null;
  title: string;
  body: string;
  externalUrl: string;
  author: string;
  payload: unknown;
};

export type IgnoredInboundEvent = {
  ignored: true;
  reason: string;
  deliveryId: string | null;
};

export type AdapterResult = NormalizedInboundEvent | AcknowledgedInboundEvent | IgnoredInboundEvent;

export type EventAdapter = {
  type: string;
  normalize(headers: Headers, rawBody: string, parsedJson: unknown): AdapterResult;
};
