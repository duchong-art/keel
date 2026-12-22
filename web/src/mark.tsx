import type { ReactNode } from "react";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function Marked({ text, spans }: { text: string; spans: string[] }) {
  const unique = [...new Set(spans.filter((span) => span && text.includes(span)))];
  if (!unique.length) return <>{text}</>;
  const pattern = new RegExp(unique.map(escapeRegExp).join("|"), "g");
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(text.slice(last, index));
    nodes.push(<mark key={`${index}-${match[0]}`}>{match[0]}</mark>);
    last = index + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <>{nodes}</>;
}
