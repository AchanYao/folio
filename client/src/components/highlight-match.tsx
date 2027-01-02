import { Fragment } from "react";

export function HighlightMatch({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim();
  if (!trimmed) return <>{text}</>;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const segments = text.split(new RegExp(`(${escaped})`, "ig"));
  return (
    <>
      {segments.map((segment, index) => (
        segment.length === 0 ? null : index % 2 === 1
          ? <mark key={index} className="hl">{segment}</mark>
          : <Fragment key={index}>{segment}</Fragment>
      ))}
    </>
  );
}
