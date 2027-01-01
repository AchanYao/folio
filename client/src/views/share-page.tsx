import { useEffect, useRef, useState } from "react";
import { FOLIO_LANGUAGE_HEADER } from "@shared/dto/common";
import { SHARE_HEADER, type ShareView } from "@shared/share-link";
import { ActivityMarkdown } from "@/views/detail/activity-markdown";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { formatWhen } from "@/lib/format";
import { runStatusLabel, stageKindLabel, stageStatusLabel, taskStatusLabel, workflowLabel } from "@/lib/labels";
import { shareExpired, shareExpiryDelay, shareTokenFromHash, SHARE_POLL_MS } from "@/lib/share-link";
import { useDocumentVisible } from "@/lib/use-visibility";

type Phase = "loading" | "ready" | "unavailable";

export function ShareLanding({ onBack }: { onBack: () => void }) {
  const t = useTranslator();
  return (
    <main className="page-wrap share-page share-landing">
      <section className="panel flat stack">
        <p className="tiny">{t("shareReadonly")}</p>
        <h2>{t("shareLandingTitle")}</h2>
        <p className="muted">{t("shareLandingBody")}</p>
        <div className="detail-actions">
          <Button type="button" variant="outline" size="sm" onClick={onBack}>{t("shareLandingBack")}</Button>
        </div>
      </section>
    </main>
  );
}

export function SharePage() {
  const language = useLanguage();
  const t = useTranslator();
  const visible = useDocumentVisible();
  const [token, setToken] = useState(() => shareTokenFromHash(window.location.hash));
  const [reload, setReload] = useState(0);
  const [phase, setPhase] = useState<Phase>("loading");
  const [view, setView] = useState<ShareView | null>(null);
  const generation = useRef(0);
  const halted = useRef(false);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const wasVisibleRef = useRef(visible);
  const lastResumeRef = useRef(0);

  useEffect(() => {
    const sync = () => setToken(shareTokenFromHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    halted.current = false;
    setView(null);
    if (!token) {
      setPhase("unavailable");
      return;
    }
    setPhase("loading");
    let cancel = false;
    let closed = false;
    const load = async () => {
      if (cancel || closed || halted.current || generation.current !== mine) return;
      try {
        const response = await fetch("/api/share", {
          credentials: "omit",
          cache: "no-store",
          headers: { [SHARE_HEADER]: token, [FOLIO_LANGUAGE_HEADER]: language },
        });
        if (cancel || closed || generation.current !== mine) return;
        if (halted.current) return;
        if (!response.ok) {
          closed = true;
          setView(null);
          setPhase("unavailable");
          return;
        }
        const data = await response.json() as ShareView;
        if (cancel || closed || generation.current !== mine) return;
        if (halted.current) return;
        if (shareExpired(data.expiresAt, Date.now())) {
          closed = true;
          setView(null);
          setPhase("unavailable");
          return;
        }
        setView(data);
        setPhase("ready");
      } catch {
        if (!cancel && !closed && generation.current === mine) setPhase((current) => current === "ready" ? current : "unavailable");
      }
    };
    loadRef.current = load;
    void load();
    return () => {
      cancel = true;
      loadRef.current = null;
    };
  }, [token, language, reload]);

  useEffect(() => {
    const resumed = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!token || !visible) return;
    if (resumed && Date.now() - lastResumeRef.current >= 2000) {
      lastResumeRef.current = Date.now();
      void loadRef.current?.();
    }
    const poll = window.setInterval(() => {
      if (!halted.current) void loadRef.current?.();
    }, SHARE_POLL_MS);
    return () => window.clearInterval(poll);
  }, [token, visible]);

  useEffect(() => {
    if (!view) return;
    const mine = generation.current;
    const expiresAt = view.expiresAt;
    let cancel = false;
    let timer = 0;
    const finish = () => {
      if (cancel || generation.current !== mine) return;
      halted.current = true;
      setView(null);
      setPhase("unavailable");
    };
    const arm = () => {
      const delay = shareExpiryDelay(expiresAt, Date.now());
      if (delay === 0) {
        finish();
        return;
      }
      timer = window.setTimeout(() => {
        if (cancel || generation.current !== mine) return;
        if (shareExpired(expiresAt, Date.now())) finish();
        else arm();
      }, delay);
    };
    arm();
    return () => {
      cancel = true;
      window.clearTimeout(timer);
    };
  }, [view]);

  if (phase !== "ready" || !view) {
    return (
      <div className="share-shell">
        <main className="page-wrap share-page">
          <p className="muted">{phase === "loading" ? t("shareLoading") : t("shareUnavailable")}</p>
          {phase === "unavailable" ? <Button type="button" variant="outline" size="sm" onClick={() => setReload((value) => value + 1)}>{t("shareRefresh")}</Button> : null}
        </main>
      </div>
    );
  }

  const current = view.task.currentStage;
  return (
    <div className="share-shell">
      <main className="page-wrap share-page">
      <header>
        <p className="tiny">{t("shareReadonly")}</p>
        <h1 className="break">{view.task.title}</h1>
        <div className="chips">
          <span className="chip" data-kind={view.task.status}>{taskStatusLabel(view.task.status, language)}</span>
          <span className="chip" data-kind={view.task.workflowState}>{workflowLabel(view.task.workflowState, language)}</span>
          {current ? <span className="tiny">{t("stagePosition", current.position + 1, current.total)} {current.name}</span> : null}
          <span className="tiny">{formatWhen(view.task.updatedAt, language)}</span>
          <span className="tiny">{t("shareExpires", formatWhen(view.expiresAt, language, "absolute"))}</span>
        </div>
      </header>
      <section className="panel flat" aria-label={t("stagePosition", current ? current.position + 1 : 0, view.stages.length)}>
        {view.stages.length === 0 ? <p className="muted">{t("shareNoStages")}</p> : (
          <ol className="share-stages">
            {view.stages.map((stage) => (
              <li key={`${stage.position}:${stage.name}`} className="share-stage" data-current={stage.isCurrent ? "true" : "false"}>
                <div className="chips">
                  <strong className="break">{t("stagePosition", stage.position + 1, view.stages.length)} {stage.name}</strong>
                  <span className="chip">{stageStatusLabel(stage.status, language)}</span>
                  {stage.kind ? <span className="tiny">{stageKindLabel(stage.kind, language)}</span> : null}
                  {stage.autoAdvance !== undefined ? <span className="tiny">{stage.autoAdvance ? t("shareAutoAdvance") : t("shareManualAdvance")}</span> : null}
                </div>
                {stage.latestRun ? (
                  <p className="tiny">
                    {t("shareAttempt", stage.latestRun.attempt)}
                    {" · "}{runStatusLabel(stage.latestRun.status, language)}
                    {" · "}{formatWhen(stage.latestRun.startedAt, language)}
                    {stage.latestRun.finishedAt ? ` – ${formatWhen(stage.latestRun.finishedAt, language)}` : ""}
                  </p>
                ) : null}
                {stage.latestRun?.deliverySummary ? (
                  <div>
                    <p className="tiny">{t("shareDelivery")}</p>
                    <ActivityMarkdown body={stage.latestRun.deliverySummary} />
                  </div>
                ) : null}
                {stage.promptTemplate !== undefined ? (
                  <div>
                    <p className="tiny">{t("sharePrompt")}</p>
                    <pre className="share-raw">{stage.promptTemplate}</pre>
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>
      {view.comments ? (
        <section className="panel flat" aria-label={t("shareComments")}>
          <h2>{t("shareComments")}</h2>
          {view.comments.length === 0 ? <p className="muted">{t("shareNoComments")}</p> : (
            <ol className="share-stages">
              {view.comments.map((comment, index) => (
                <li key={`${comment.createdAt}:${index}`} className="share-stage">
                  <p className="tiny">{comment.actorName} · {formatWhen(comment.createdAt, language, "absolute")}</p>
                  <ActivityMarkdown body={comment.body} />
                </li>
              ))}
            </ol>
          )}
        </section>
      ) : null}
      <Button type="button" variant="outline" size="sm" onClick={() => setReload((value) => value + 1)}>{t("shareRefresh")}</Button>
      </main>
    </div>
  );
}
