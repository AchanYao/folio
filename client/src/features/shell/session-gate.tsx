import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import type { MetaDto, SessionDto } from "@shared/dto/common";
import { ApiError, api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import type { OnboardingFinish } from "@/lib/onboarding";
import { Login } from "@/views/login";

const onboardingStorageKey = "folio.onboarding.v1";
const sidebarStorageKey = "folio.sidebar-collapsed";

export type DeskSession = {
  meta: MetaDto;
  authRequired: boolean;
  humanName: string;
  onHumanName: (name: string) => void;
  onExpired: () => void;
  onboarding: OnboardingFinish | null;
  onFinishOnboarding: (result: OnboardingFinish) => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
};

function readOnboarding(): OnboardingFinish | null {
  try {
    const saved = localStorage.getItem(onboardingStorageKey);
    if (saved === "completed" || saved === "skipped") return saved;
  } catch { /* Storage is optional. */ }
  return null;
}

export function SessionGate({ Desk }: { Desk: ComponentType<DeskSession> }) {
  const t = useTranslator();
  const [meta, setMeta] = useState<MetaDto | null>(null);
  const [bootError, setBootError] = useState(false);
  const [session, setSession] = useState<{ id: number; name: string; authRequired: boolean } | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [sessionProbe, setSessionProbe] = useState(0);
  // This browser preference outlives the login session, even without storage.
  const [onboarding, setOnboarding] = useState(readOnboarding);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem(sidebarStorageKey) === "1"; }
    catch { return false; }
  });
  const generation = useRef(0);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  function toggleSidebar() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    try { localStorage.setItem(sidebarStorageKey, next ? "1" : "0"); } catch { /* Keep this page usable. */ }
  }

  function finishOnboarding(result: OnboardingFinish) {
    if (onboarding) return;
    const saved = readOnboarding();
    if (saved) {
      setOnboarding(saved);
      return;
    }
    setOnboarding(result);
    try { localStorage.setItem(onboardingStorageKey, result); } catch { /* Keep this page usable. */ }
  }

  useEffect(() => {
    function syncOnboarding() {
      const saved = readOnboarding();
      if (saved) setOnboarding(saved);
    }
    function onStorage(event: StorageEvent) {
      if (event.key === onboardingStorageKey) syncOnboarding();
    }
    window.addEventListener("storage", onStorage);
    syncOnboarding();
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const signIn = useCallback((csrf: string, name: string, authRequired = true) => {
    api.csrf = csrf;
    setSession({ id: ++generation.current, name, authRequired });
    setCheckingSession(false);
  }, []);

  const updateHumanName = useCallback((name: string) => {
    setSession((current) => current && current.name !== name ? { ...current, name } : current);
  }, []);

  const recheckSession = useCallback(() => {
    generation.current += 1;
    api.csrf = null;
    setSession(null);
    setCheckingSession(true);
    setSessionProbe((probe) => probe + 1);
  }, []);

  const expire = useCallback(() => {
    const current = sessionRef.current;
    if (current && generation.current === current.id) recheckSession();
  }, [recheckSession]);

  useLayoutEffect(() => {
    api.onSessionExpired = session ? expire : null;
    return () => { api.onSessionExpired = null; };
  }, [session, expire]);

  useEffect(() => {
    let stop = false;
    api.request<MetaDto>("/api/meta").then((data) => {
      if (!stop) setMeta(data);
    }).catch(() => { if (!stop) setBootError(true); });
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const initial = generation.current;
    const loadSession = () => api.request<SessionDto>("/api/auth/me", { signal });
    // Let the first tab's Set-Cookie land before other tabs ask for a session.
    const sessionRequest = navigator.locks
      ? navigator.locks.request("folio.session-bootstrap", { signal }, loadSession)
      : loadSession();
    sessionRequest.then((me) => {
      if (!signal.aborted && generation.current === initial) signIn(me.csrf, me.humanName, me.authRequired);
    }).catch((error: unknown) => {
      if (signal.aborted || generation.current !== initial) return;
      if (!(error instanceof ApiError && error.status === 401)) setBootError(true);
      setCheckingSession(false);
    });
    return () => controller.abort();
  }, [sessionProbe, signIn]);

  if (!meta || checkingSession || bootError) return <main className="login"><p className="muted">{bootError ? t("folioDidNotRespond") : t("readingLocalData")}</p></main>;
  if (!session) return <Login meta={meta} onIn={signIn} onPassphraseCleared={recheckSession} />;
  return <Desk key={session.id} meta={meta} authRequired={session.authRequired} humanName={session.name} onHumanName={updateHumanName} onExpired={expire} onboarding={onboarding} onFinishOnboarding={finishOnboarding} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} />;
}
