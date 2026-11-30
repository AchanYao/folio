import { useState } from "react";
import type { FormEvent } from "react";
import type { MetaDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";

export function Login({ meta, onIn }: { meta: MetaDto; onIn: (csrf: string, name: string) => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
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
      api.csrf = result.csrf;
      onIn(result.csrf, result.humanName);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "登录失败";
      const hint = err instanceof ApiError ? err.hint : undefined;
      setError(hint ? `${message} ${hint}` : message);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="app-root">
      {meta.demo ? <div className="demo-banner">示例数据 · 未连接真实 Paseo · 不会写入日常数据库</div> : null}
      <main className="login">
        <form className="login-card" onSubmit={submit}>
          <p className="tiny">案牍</p>
          <h1>Folio</h1>
          <p className="muted">人和各台设备上的代理共用一份任务。派发由你决定，人工门禁仍由你通过。</p>
          <Field label="本机口令">
            <input autoFocus type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="current-password" />
          </Field>
          <p className="tiny">
            {meta.demo
              ? "示例模式口令是 demo-owner。数据在独立的 demo 目录。"
              : `口令写在数据目录 ${meta.dataDirName}/owner-passphrase.txt，只留在这台机器上。`}
          </p>
          {error ? <p className="note bad">{error}</p> : null}
          <Button type="submit" disabled={pending}>{pending ? "正在核对…" : "进入 Folio"}</Button>
        </form>
      </main>
    </div>
  );
}
