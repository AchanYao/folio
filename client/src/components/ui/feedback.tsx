import { useEffect, useRef, useState } from "react";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message as localized, type DisplayText } from "@/lib/messages";

export function notify(message: DisplayText) {
  window.dispatchEvent(new CustomEvent("folio:feedback", { detail: message }));
}

export async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    notify(localized("copiedToClipboard"));
  } catch {
    notify(localized("couldNotCopySelectAnd"));
  }
}

export function Feedback() {
  const language = useLanguage();
  const [message, setMessage] = useState<DisplayText>("");
  const [serial, setSerial] = useState(0);
  useEffect(() => {
    let timer: number;
    const receive = (event: Event) => {
      window.clearTimeout(timer);
      setMessage((event as CustomEvent<DisplayText>).detail);
      setSerial((n) => n + 1);
      timer = window.setTimeout(() => setMessage(""), 4500);
    };
    window.addEventListener("folio:feedback", receive);
    return () => { window.clearTimeout(timer); window.removeEventListener("folio:feedback", receive); };
  }, []);
  return <div className="feedback" role="status" aria-live="polite" aria-atomic="true">{message && <span key={serial}>{display(message, language)}</span>}</div>;
}

export function usePending() {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  return {
    pending,
    begin() { if (lock.current) return false; lock.current = true; setPending(true); return true; },
    end() { lock.current = false; setPending(false); },
  };
}

export function ResourceError({ label, resource }: { label: string; resource: { error: DisplayText | null; retry: () => void } }) {
  const language = useLanguage();
  const t = useTranslator();
  if (!resource.error) return null;
  return <p className="note bad" role="status">{t("resourceLoadFailed", label, display(resource.error, language))}<button type="button" className="linkish" onClick={resource.retry}>{t("retry")}</button></p>;
}
