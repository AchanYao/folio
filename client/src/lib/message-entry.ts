export type MessageEntry = readonly [zhCN: string, en: string, enSingular?: string, countIndex?: number];

type CatalogEntries<T> = { readonly [K in keyof T]: MessageEntry };

export function messageCatalog<const T extends CatalogEntries<T>>(entries: T): T {
  return entries;
}
