export type MessageEntry = readonly [zhCN: string, en: string, enSingular?: string, countIndex?: number];

export type MessageCatalog = Readonly<Record<string, MessageEntry>>;

type CatalogEntries<T> = { readonly [K in keyof T]: MessageEntry };

// Augmented by each client/src/features/<domain>/messages.ts via declare module.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MessageCatalogRegistry {}

export interface CollectedMessageCatalogs {
  readonly byDomain: Readonly<Record<string, MessageCatalog>>;
  readonly catalogs: readonly MessageCatalog[];
  readonly messages: ReadonlyMap<string, MessageEntry>;
}

const FEATURE_CATALOG_PATH_RE = /^\.\.\/features\/([a-z0-9]+(?:-[a-z0-9]+)*)\/messages\.ts$/;

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is MessageCatalog {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function messageCatalog<const T extends CatalogEntries<T>>(entries: T): T {
  return entries;
}

export function collectMessageCatalogs(modules: Record<string, unknown>): CollectedMessageCatalogs {
  const parsed: Array<{ domain: string; catalog: MessageCatalog }> = [];
  for (const [modulePath, exported] of Object.entries(modules)) {
    const match = FEATURE_CATALOG_PATH_RE.exec(modulePath);
    if (!match) {
      throw new Error(`Invalid feature message catalog path: ${modulePath}`);
    }
    if (!isPlainObject(exported)) {
      throw new Error(`Feature message catalog default export must be a plain object: ${modulePath}`);
    }
    parsed.push({ domain: match[1], catalog: exported });
  }

  parsed.sort((a, b) => byCodePoint(a.domain, b.domain));
  if (parsed.length === 0) {
    throw new Error("No feature message catalogs were loaded.");
  }

  const byDomain: Record<string, MessageCatalog> = Object.create(null) as Record<string, MessageCatalog>;
  const messages = new Map<string, MessageEntry>();
  const owners = new Map<string, string>();
  const conflicts: string[] = [];

  for (const { domain, catalog } of parsed) {
    byDomain[domain] = catalog;
    for (const [key, entry] of Object.entries(catalog)) {
      const previousDomain = owners.get(key);
      if (previousDomain !== undefined) {
        conflicts.push(`"${key}" (${previousDomain}, ${domain})`);
      } else {
        owners.set(key, domain);
        messages.set(key, entry);
      }
    }
  }

  if (conflicts.length > 0) {
    throw new Error(`Duplicate message keys across domains: ${conflicts.join("; ")}`);
  }

  Object.freeze(byDomain);
  const catalogs = Object.freeze(Object.values(byDomain));
  return { byDomain, catalogs, messages };
}
