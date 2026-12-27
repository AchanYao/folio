import { useEffect, useState } from "react";

export function useMinWidth(px: number): boolean {
  const [matches, setMatches] = useState(() => window.innerWidth >= px);
  useEffect(() => {
    const sync = () => setMatches(window.innerWidth >= px);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [px]);
  return matches;
}
