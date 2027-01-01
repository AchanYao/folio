import { createContext, useContext, useMemo, type ReactNode } from "react";
import { extensionRegistry, type ExtensionRegistry } from "./registry";
import type { ThreadSlotContextValue } from "./types";

const DEFAULT_THREAD_CONTEXT: ThreadSlotContextValue = {
  taskId: null,
  connectionId: null,
  workspaceId: null,
  agentId: null,
};

const ExtensionRegistryContext = createContext<ExtensionRegistry>(extensionRegistry);
const ThreadSlotContext = createContext<ThreadSlotContextValue>(DEFAULT_THREAD_CONTEXT);

export function ExtensionRegistryProvider({
  registry,
  children,
}: {
  registry: ExtensionRegistry;
  children: ReactNode;
}) {
  return (
    <ExtensionRegistryContext.Provider value={registry}>
      {children}
    </ExtensionRegistryContext.Provider>
  );
}

export function useExtensionRegistry(): ExtensionRegistry {
  return useContext(ExtensionRegistryContext);
}

export function ThreadSlotContextProvider({
  taskId = null,
  connectionId = null,
  workspaceId = null,
  agentId = null,
  children,
}: {
  taskId?: string | null;
  connectionId?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
  children: ReactNode;
}) {
  const value = useMemo<ThreadSlotContextValue>(
    () => ({ taskId, connectionId, workspaceId, agentId }),
    [taskId, connectionId, workspaceId, agentId],
  );
  return (
    <ThreadSlotContext.Provider value={value}>
      {children}
    </ThreadSlotContext.Provider>
  );
}

export function useThreadSlotContext(): ThreadSlotContextValue {
  return useContext(ThreadSlotContext);
}
