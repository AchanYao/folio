import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { useState } from "react";
import type { FormEvent } from "react";
import type { MetaDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";

export function Login({ meta, onIn, onPassphraseCleared }: { meta: MetaDto; onIn: (csrf: string, name: string) => void; onPassphraseCleared: () => void }) {
  const language = useLanguage();
  const t = useTranslator();
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<DisplayText | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await api.request<{ csrf: string; humanName: string }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ passphrase }),
      });
      onIn(result.csrf, result.humanName);
    } catch (err) {
      if (err instanceof ApiError && err.code === "auth_not_required") {
        onPassphraseCleared();
        return;
      }
      setError(err instanceof ApiError ? err.displayText : message("loginFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="app-root">
      {meta.demo ? <div className="demo-banner">{t("demoBanner")}</div> : null}
      <main className="login">
        <form className="login-card" onSubmit={submit}>
          <p className="tiny">{t("taskDesk")}</p>
          <h1>Folio</h1>
          <p className="muted">{t("loginDescription")}</p>
          <Field label={t("localPassphrase")}>
            <input autoFocus type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="current-password" />
          </Field>
          <p className="tiny">
            {meta.demo
              ? t("demoPassphraseHelp")
              : t("localPassphraseHelp", meta.dataDirName)}
          </p>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          <Button type="submit" disabled={pending}>{pending ? t("checking") : t("enterFolio")}</Button>
        </form>
      </main>
    </div>
  );
}
