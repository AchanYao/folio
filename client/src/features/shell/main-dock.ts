import { createContext, useContext } from "react";

export const MainDockContext = createContext<HTMLElement | null>(null);

export function useMainDockHost(): HTMLElement | null {
  return useContext(MainDockContext);
}
