import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { workflowTemplateDocsUrl } from "../client/src/lib/docs.js";

const anchors = ["send-back", "auto-archive", "reuse-stage-agent", "workspace-isolation", "delay"] as const;

it.each([
  ["en", "workflow-templates.md", "README.md"],
  ["zh-CN", "workflow-templates.zh-CN.md", "README.zh-CN.md"],
] as const)("publishes all editor help sections in %s", (language, filename, readme) => {
  const expected = `https://github.com/AchanYao/folio/blob/main/docs/${filename}`;
  expect(workflowTemplateDocsUrl(language)).toBe(expected);
  const markdown = readFileSync(new URL(`../docs/${filename}`, import.meta.url), "utf8");
  const sections = [...markdown.matchAll(/^<a name="([^"]+)"><\/a>\s+## .+$/gm)].map((match) => match[1]);
  expect(sections).toEqual(anchors);
  for (const anchor of anchors) expect(workflowTemplateDocsUrl(language, anchor)).toBe(`${expected}#${anchor}`);
  expect(readFileSync(new URL(`../${readme}`, import.meta.url), "utf8")).toContain(`](docs/${filename})`);
});
