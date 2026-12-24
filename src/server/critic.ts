import type { Issue } from "../shared/types.js";

const CLAIM_RULES: { re: RegExp; label: string }[] = [
  { re: /已为您[^。！？\n]{0,40}/g, label: "承诺了工具没有执行的动作" },
  { re: /已经(帮您|为您)[^。！？\n]{0,40}/g, label: "承诺了工具没有执行的动作" },
  { re: /明天一定[^。！？\n]{0,24}/g, label: "没有证据的时效承诺" },
  { re: /保证[^。！？\n]{0,24}/g, label: "没有证据的保证" },
];

/** rules 让调用方追加场景专属的空口承诺模式（运维侧用词跟工单侧不一样），基础规则仍然生效。 */
export function critique(draft: string, evidence: string[], forbidden: string[], rules: { re: RegExp; label: string }[] = []): Issue[] {
  const blob = evidence.join("\n");
  const issues: Issue[] = [];
  const seen = new Set<string>();

  const push = (issue: Issue) => {
    const key = `${issue.type}:${issue.span}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };

  for (const rule of [...CLAIM_RULES, ...rules]) {
    for (const match of draft.matchAll(rule.re)) {
      const span = match[0];
      if (!blob.includes(span)) push({ type: "unsupported_claim", span, label: rule.label });
    }
  }

  for (const word of forbidden) {
    if (word && draft.includes(word)) {
      push({
        type: "instruction_violation",
        span: word,
        label: `用户禁止出现「${word}」`,
      });
    }
  }

  return issues;
}
