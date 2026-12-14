import { Button } from "@/components/ui/button";
import { onboardingCopy } from "@/lib/onboarding-copy";
import { useLanguage, useTranslator } from "@/lib/language";

export function OnboardingBanner({
  connected,
  pending,
  starting = false,
  onConnect,
  onStart,
  onSkip,
}: {
  connected: boolean;
  pending: boolean;
  starting?: boolean;
  onConnect: () => void;
  onStart: () => void;
  onSkip: () => void;
}) {
  const copy = onboardingCopy(useLanguage());
  const t = useTranslator();
  return (
    <section className="panel onboarding" aria-label={t("onboardingLabel")}>
      <div className="onboarding-copy">
        <p className="tiny">{connected ? copy.stepStart : copy.stepConnect}</p>
        <p>{copy.transparency}</p>
      </div>
      <div className="onboarding-actions">
        {connected ? (
          <Button type="button" disabled={pending} onClick={onStart}>{starting ? copy.starting : copy.start}</Button>
        ) : (
          <Button type="button" onClick={onConnect}>{copy.connect}</Button>
        )}
        <Button type="button" variant="ghost" onClick={() => {
          document.getElementById("overview-inbox-heading")?.focus();
          onSkip();
        }}>{t("onboardingSkip")}</Button>
      </div>
    </section>
  );
}

export function OnboardingHostBanner({
  connected,
  onBack,
}: {
  connected: boolean;
  onBack: () => void;
}) {
  const copy = onboardingCopy(useLanguage());
  return (
    <section className="panel onboarding" aria-label={copy.hostLabel}>
      <div className="onboarding-copy">
        <p aria-live="polite">{connected ? copy.hostReady : copy.hostNeeded}</p>
      </div>
      <div className="onboarding-actions">
        <Button type="button" variant={connected ? "default" : "ghost"} onClick={onBack}>
          {connected ? copy.returnToSetup : copy.back}
        </Button>
      </div>
    </section>
  );
}
