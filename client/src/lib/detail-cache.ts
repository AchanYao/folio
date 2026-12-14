export type DetailCache<T> = {
  get(id: string): T | null;
  set(id: string, value: T): void;
  clear(): void;
};

export function createDetailCache<T>(limit = 8): DetailCache<T> {
  const entries = new Map<string, T>();
  return {
    get(id: string): T | null {
      const value = entries.get(id);
      if (value === undefined) return null;
      entries.delete(id);
      entries.set(id, value);
      return value;
    },
    set(id: string, value: T) {
      entries.delete(id);
      entries.set(id, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear() {
      entries.clear();
    },
  };
}
