import type { ErrorCatalog } from "./types.js";

/** Attachment storage backends and the streaming multipart upload reader. */
export const storageErrors = {
  "attachment.missing_filename": { zh: "附件缺少文件名。", en: "The attachment is missing a file name." },
  "attachment.storage_unavailable": { zh: "附件存储暂时不可用。", en: "Attachment storage is temporarily unavailable." },
  "attachment.verify_failed": { zh: "附件校验失败。", en: "Attachment validation failed." },
  "attachment.backend_switched": { zh: "该附件存于旧存储后端，当前不可访问。", en: "This attachment is on the old storage backend and is currently inaccessible." },
  "attachment.file_not_found": { zh: "附件文件不存在。", en: "The attachment file does not exist." },
  "attachment.bad_key": { zh: "附件存储键无效。", en: "Invalid attachment storage key." },
  "attachment.save_failed": { zh: "无法保存附件。", en: "Could not save the attachment." },
  "attachment.read_failed": { zh: "无法读取附件。", en: "The attachment cannot be read." },
  "attachment.delete_failed": { zh: "无法删除附件。", en: "Could not delete the attachment." },
  "attachment.too_large": { zh: "附件不能超过 25MB。", en: "Attachments cannot exceed 25MB." },
  "attachment.size_mismatch": { zh: "附件大小不一致。", en: "The attachment size does not match." },
  "attachment.bad_headers": { zh: "附件响应头无效。", en: "Invalid attachment response header." },
  "multipart.file_field": { zh: "请用 multipart 字段 file 上传附件。", en: "Upload the attachment in the multipart field file." },
  "multipart.malformed": { zh: "multipart 格式不正确。", en: "Invalid multipart format." },
  "multipart.interrupted": { zh: "上传中断。", en: "Upload interrupted." },
  "multipart.too_many_parts": { zh: "上传部件太多。", en: "Too many upload parts." },
  "multipart.single_file": { zh: "一次只能上传一个附件。", en: "Only one attachment can be uploaded at a time." },
  "multipart.too_many_fields": { zh: "表单字段太多。", en: "Too many form fields." },
  "multipart.field_too_long": { zh: "表单字段太长。", en: "A form field is too long." },
} as const satisfies ErrorCatalog;