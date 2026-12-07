export function commentMentionLabel(stage: { position: number; name: string }): string {
  return `@#${stage.position + 1} ${stage.name.replace(/[\r\n\u2028\u2029]+/g, " ")}`;
}
