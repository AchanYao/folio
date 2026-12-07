import { useEffect, useRef, useState, type FormEvent } from "react";
import type { TemplateImportPreview, TemplateShare } from "@shared/template-share";
import { MAX_JSON_BYTES } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { notify, usePending } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { explainError } from "@/lib/labels";

type ShareDialogProps = { onClose: () => void; onCloseAutoFocus: (event: Event) => void };

export function ImportTemplateDialog({ onClose, onCloseAutoFocus, onPreview }: ShareDialogProps & { onPreview: (preview: TemplateImportPreview) => void }) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const fileTicket = useRef(0);
  const active = useRef<AbortController | null>(null);
  const preview = usePending();
  useEffect(() => () => { fileTicket.current += 1; active.current?.abort(); }, []);

  async function readFile(chosen: File) {
    const ticket = ++fileTicket.current;
    setError("");
    if (!/\.json$/i.test(chosen.name) || chosen.size > MAX_JSON_BYTES) {
      setReading(false);
      setError("请选择不超过 1 MiB 的 .json 文件。");
      return;
    }
    setReading(true);
    try {
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await chosen.arrayBuffer());
      if (ticket !== fileTicket.current) return;
      setText(contents);
      setFileName(chosen.name);
    } catch {
      if (ticket === fileTicket.current) setError("无法读取文件，请确认是 UTF-8 编码的 JSON。");
    } finally {
      if (ticket === fileTicket.current) setReading(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (reading || preview.pending || !text.trim()) return;
    if (text.length > MAX_JSON_BYTES || new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
      setError("模板 JSON 超过 1 MiB。请缩短内容后重试。");
      return;
    }
    if (!preview.begin()) return;
    setError("");
    const request = new AbortController();
    active.current = request;
    try {
      const result = await api.request<TemplateImportPreview>("/api/templates/import/preview", { method: "POST", body: text, signal: request.signal });
      if (!request.signal.aborted) onPreview(result);
    } catch (issue) {
      if (!request.signal.aborted) setError(explainError(issue));
    } finally {
      if (!request.signal.aborted) preview.end();
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title="导入模板"
    description="第 1 步（共 2 步）：选择本地 .json 文件或粘贴 JSON，最大 1 MiB。核对后才会保存。"
    className="template-share-dialog" onCloseAutoFocus={onCloseAutoFocus}>
    <form className="form-grid" onSubmit={(event) => void submit(event)}>
      <div className="detail-actions">
        <input ref={file} type="file" accept=".json,application/json" className="sr-only" tabIndex={-1} aria-label="选择 JSON 文件" onChange={(event) => {
          const chosen = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (chosen) void readFile(chosen);
        }} />
        <Button type="button" variant="outline" disabled={preview.pending} onClick={() => file.current?.click()}>选择 JSON 文件</Button>
        <span className="tiny break" role="status">{reading ? "正在读取文件…" : fileName}</span>
      </div>
      <Field label="模板 JSON">
        <textarea rows={7} value={text} readOnly={preview.pending} spellCheck={false} onChange={(event) => {
          fileTicket.current += 1;
          setReading(false);
          setFileName("");
          setText(event.target.value);
          setError("");
        }} />
      </Field>
      {error ? <p className="note bad" role="alert">{error}</p> : null}
      <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
        <Button type="submit" disabled={reading || preview.pending || !text.trim()}>{preview.pending ? "正在校验…" : "核对模板"}</Button>
      </div>
    </form>
  </Dialog>;
}

export function ExportTemplateDialog({ id, onClose, onCloseAutoFocus }: ShareDialogProps & { id: string }) {
  const [share, setShare] = useState<TemplateShare | null>(null);
  const [error, setError] = useState("");
  const [manualCopy, setManualCopy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    api.request<TemplateShare>(`/api/templates/${encodeURIComponent(id)}/export`, { method: "POST", signal: request.signal })
      .then((value) => { if (!request.signal.aborted) setShare(value); })
      .catch((issue: unknown) => { if (!request.signal.aborted) setError(explainError(issue)); });
    return () => request.abort();
  }, [id]);

  const text = share ? JSON.stringify(share) : "";
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      notify("已复制模板 JSON");
    } catch {
      setManualCopy(true);
    }
  }
  function download() {
    if (!share) return;
    const filename = share.template.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "folio-template";
    const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${filename}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title="导出模板"
    description="导出已保存的模板定义，不含结构化凭据、宿主机连接、目录路径或任务记录。"
    className="template-share-dialog" onCloseAutoFocus={onCloseAutoFocus}>
    <div className="form-grid">
      <p className="note">模板说明、阶段提示词（含评审说明）和超限引导提示词将原样导出。Folio 不会自动脱敏，请在分享前检查其中是否含私密信息。</p>
      {share ? <p className="break"><strong>{share.template.name}</strong> · {share.template.stages.length} 个阶段</p> : null}
      {!share && !error ? <p className="tiny" role="status">正在读取已保存模板…</p> : null}
      {error ? <p className="note bad" role="alert">{error}</p> : null}
      {share && manualCopy ? <Field label="模板 JSON" hint="剪贴板不可用，请在下方手动复制。"><textarea rows={4} readOnly value={text} onFocus={(event) => event.target.select()} /></Field> : null}
      <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
        <Button type="button" variant="outline" disabled={!share} onClick={() => void copy()}>复制 JSON</Button>
        <Button type="button" disabled={!share} onClick={download}>下载 JSON 文件</Button>
      </div>
    </div>
  </Dialog>;
}
