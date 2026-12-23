function cleanFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (const char of base) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) cleaned += char;
  }
  return cleaned.trim();
}

function normalizedMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

const FALLBACK_EXTENSIONS: Record<string, { prefix: string; ext: string }> = {
  "image/png": { prefix: "pasted-image", ext: ".png" },
  "image/jpeg": { prefix: "pasted-image", ext: ".jpg" },
  "image/webp": { prefix: "pasted-image", ext: ".webp" },
  "image/gif": { prefix: "pasted-image", ext: ".gif" },
  "application/pdf": { prefix: "pasted-file", ext: ".pdf" },
  "text/plain": { prefix: "pasted-file", ext: ".txt" },
};

export function extractClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
  const files: File[] = [];
  if (clipboardData?.files?.length) {
    files.push(...Array.from(clipboardData.files));
    return files;
  }
  if (clipboardData?.items?.length) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files;
}

export function normalizeClipboardFilename(file: File, seq: number): { file: File; usedFallback: boolean } {
  if (cleanFilename(file.name).length > 0) {
    return { file, usedFallback: false };
  }
  const spec = FALLBACK_EXTENSIONS[normalizedMime(file.type)];
  const fallbackName = spec
    ? `${spec.prefix}-${seq}${spec.ext}`
    : `pasted-file-${seq}`;
  return {
    file: new File([file], fallbackName, { type: file.type, lastModified: file.lastModified }),
    usedFallback: true,
  };
}
