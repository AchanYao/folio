/** Error copy shared by the server, the HTTP layer and the CLI. */

export type ErrorLanguage = "zh" | "en";

/** Values substituted into `{name}` placeholders. `label` is translated for English. */
export type ErrorParams = Record<string, string | number>;

export type ErrorText = { zh: string; en: string };

export type ErrorEntry = ErrorText & { hint?: ErrorText };

export type ErrorCatalog = Record<string, ErrorEntry>;
