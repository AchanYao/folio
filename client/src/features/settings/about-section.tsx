import { useId } from "react";
import type { MetaDto } from "@shared/dto/common";
import { useTranslator } from "@/lib/language";

const RELEASES_URL = "https://github.com/AchanYao/folio/releases";

function formatAppVersion(version: string | undefined): string {
  const trimmed = version?.trim();
  if (!trimmed) return "—";
  if (trimmed === "unknown") return trimmed;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function formatSdkVersion(version: string | undefined): string {
  const trimmed = version?.trim();
  return trimmed ? `@getpaseo/client ${trimmed}` : "—";
}

export function AboutSection({ meta }: { meta?: MetaDto }) {
  const t = useTranslator();
  const aboutId = useId();
  const appVersion = formatAppVersion(meta?.appVersion);
  const sdkVersion = formatSdkVersion(meta?.sdkVersion);

  return (
    <section className="settings-section" id="settings-about" aria-labelledby={aboutId}>
      <header className="settings-section-head">
        <h3 id={aboutId}>{t("aboutSection")}</h3>
        <p>{t("aboutSectionLead")}</p>
      </header>
      <div className="settings-panel">
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="field-label">{t("aboutVersion")}</span>
            <span className="field-hint">{t("aboutVersionHint")}</span>
          </div>
          <div className="settings-row-controls">
            <div className="settings-about-meta">
              <span className="settings-about-value" data-testid="about-app-version">{appVersion}</span>
              <a className="settings-about-link" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
                {t("aboutReleasesLink")}
              </a>
            </div>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="field-label">{t("aboutPaseoSdk")}</span>
            <span className="field-hint">{t("aboutPaseoSdkHint")}</span>
          </div>
          <div className="settings-row-controls">
            <span className="settings-about-value" data-testid="about-sdk-version">{sdkVersion}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
