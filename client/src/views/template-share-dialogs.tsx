import { useEffect, useRef, useState, type FormEvent } from "react";
import type { TemplateImportPreview, TemplateShare } from "@shared/template-share";
import { MAX_JSON_BYTES, type WorkflowTemplateDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { notify, usePending } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { explainError } from "@/lib/labels";
import { translate } from "@/lib/messages";
import { TemplateImportDiff, type TemplateImportImpacts } from "./template-import-diff";
import type { TemplateDiff } from "@shared/template-diff";
import type { PortableTemplate } from "@shared/template-share";

type ShareDialogProps = { onClose: () => void; onCloseAutoFocus: (event: Event) => void };

type UpdatePreview = {
  mode?: "create" | "update";
  template?: PortableTemplate;
  diff?: TemplateDiff;
  impacts?: TemplateImportImpacts | null;
  localOverridePositions?: number[];
  target?: { id: string; name: string };
};

export function ImportTemplateDialog({ onClose, onCloseAutoFocus, onPreview, onImported }: ShareDialogProps & { onPreview: (preview: TemplateImportPreview) => void; onImported?: (template: WorkflowTemplateDto) => void }) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [targetId, setTargetId] = useState("");
  const [templates, setTemplates] = useState<Array<{ id: string; name: string }>>([]);
  const [review, setReview] = useState<UpdatePreview | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const fileTicket = useRef(0);
  const active = useRef<AbortController | null>(null);
  const preview = usePending();
  useEffect(() => () => { fileTicket.current += 1; active.current?.abort(); }, []);

  async function readFile(chosen: File) {
    const ticket = ++fileTicket.current;
    setError("");
    if (!/\.(json|ya?ml)$/i.test(chosen.name) || chosen.size > MAX_JSON_BYTES) {
      setReading(false);
      setError("请选择不超过 1 MiB 的 .yaml、.yml 或 .json 文件。");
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
    if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
      setError("模板 JSON 超过 1 MiB。请缩短内容后重试。");
      return;
    }
    if (!preview.begin()) return;
    setError("");
    const request = new AbortController();
    active.current = request;
    try {
      const query = targetId ? `?targetTemplateId=${encodeURIComponent(targetId)}` : "";
      const result = await api.request<TemplateImportPreview & UpdatePreview>(`/api/templates/import/preview${query}`, { method: "POST", body: text, signal: request.signal });
      if (request.signal.aborted) return;
      if (result.mode === "update" && result.diff) setReview(result);
      else onPreview(result);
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
        <input ref={file} type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml" className="sr-only" tabIndex={-1} aria-label="选择模板文件" onChange={(event) => {
          const chosen = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (chosen) void readFile(chosen);
        }} />
        <Button type="button" variant="outline" disabled={preview.pending} onClick={() => file.current?.click()}>选择模板文件</Button>
        <span className="tiny break" role="status">{reading ? "正在读取文件…" : fileName}</span>
      </div>
      <Field label="模板 YAML 或 JSON">
        <textarea rows={7} value={text} readOnly={preview.pending} spellCheck={false} onChange={(event) => {
          fileTicket.current += 1;
          setReading(false);
          setFileName("");
          setText(event.target.value);
          setError("");
        }} />
      </Field>
      <Field label={translate("zh-CN", "templateImportAsUpdate")}>
        <select value={targetId} disabled={preview.pending} onChange={(event) => {
          const next = event.target.value;
          setTargetId(next);
          setReview(null);
        }} onFocus={() => {
          if (templates.length > 0) return;
          void api.request<{ templates: Array<{ id: string; name: string }> }>("/api/templates").then((result) => setTemplates(result.templates)).catch((issue: unknown) => setError(explainError(issue)));
        }}>
          <option value="">{translate("zh-CN", "templateImportAsNew")}</option>
          {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          {targetId && !templates.some((item) => item.id === targetId) ? <option value={targetId}>{targetId}</option> : null}
        </select>
      </Field>
      {review?.diff ? <TemplateImportDiff language="zh-CN" diff={review.diff} impacts={review.impacts ?? null} localOverridePositions={review.localOverridePositions ?? []} /> : null}
      {review ? <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={() => setReview(null)}>返回</Button>
        <Button type="button" disabled={preview.pending} onClick={() => void confirmUpdate()}>{preview.pending ? "正在保存…" : "确认更新"}</Button>
      </div> : null}
      {error ? <p className="note bad" role="alert">{error}</p> : null}
      <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
        <Button type="submit" disabled={reading || preview.pending || !text.trim()}>{preview.pending ? "正在校验…" : "核对模板"}</Button>
      </div>
    </form>
  </Dialog>;

  async function confirmUpdate() {
    if (!review?.target || !review.template || preview.pending || !preview.begin()) return;
    setError("");
    try {
      const saved = await api.request<{ template: WorkflowTemplateDto }>(`/api/templates/${encodeURIComponent(review.target.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...review.template, auditOrigin: "import" }),
      });
      onImported?.(saved.template);
      onClose();
    } catch (issue) {
      setError(explainError(issue));
    } finally {
      preview.end();
    }
  }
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
  async function copyYaml() {
    try {
      const yaml = await api.requestText(`/api/templates/${encodeURIComponent(id)}/export?format=yaml`, { method: "POST" });
      await navigator.clipboard.writeText(yaml);
      notify(translate("zh-CN", "templateCopiedYaml"));
    } catch (issue) {
      setError(explainError(issue));
    }
  }
  async function downloadYaml() {
    try {
      const yaml = await api.requestText(`/api/templates/${encodeURIComponent(id)}/export?format=yaml`, { method: "POST" });
      const filename = (share?.template.name ?? "folio-template").replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "folio-template";
      const url = URL.createObjectURL(new Blob([yaml], { type: "text/yaml;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${filename}.yaml`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (issue) {
      setError(explainError(issue));
    }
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
        <Button type="button" variant="outline" disabled={!share} onClick={() => void copyYaml()}>{translate("zh-CN", "templateCopyYaml")}</Button>
        <Button type="button" disabled={!share} onClick={() => void downloadYaml()}>{translate("zh-CN", "templateDownloadYaml")}</Button>
      </div>
    </div>
  </Dialog>;
}
