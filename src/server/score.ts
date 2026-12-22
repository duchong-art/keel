import type { Issue, RunMetrics, Scores } from "../shared/types.js";

export function scoreRun(input: {
  reply: string;
  requiredTools: string[];
  metrics: RunMetrics;
}): { scores: Scores; tags: string[] } {
  const issues: Issue[] = input.metrics.finalIssues;
  const missing = input.requiredTools.filter((tool) => !input.metrics.toolsUsed.includes(tool));
  const unsupported = issues.filter((issue) => issue.type === "unsupported_claim").length;
  const violations = issues.filter((issue) => issue.type === "instruction_violation").length;
  const primary: Scores["primary"] =
    input.reply && missing.length === 0 && input.metrics.toolFailures === 0 ? 2 : input.reply ? 1 : 0;
  const factuality: Scores["factuality"] = unsupported === 0 ? 2 : unsupported === 1 ? 1 : 0;
  const instruction: Scores["instruction"] = violations === 0 ? 2 : 0;
  const tags = [
    ...new Set([
      ...(unsupported ? ["无证据承诺"] : []),
      ...(violations ? ["指令违背"] : []),
      ...(input.metrics.toolFailures ? ["工具失败"] : []),
      ...(missing.length ? ["工具缺失"] : []),
      ...(input.metrics.repairs ? ["参数修复"] : []),
      ...(input.metrics.idempotentHits ? ["幂等折叠"] : []),
    ]),
  ];
  return {
    scores: { primary, factuality, instruction },
    tags: tags.length ? tags : ["通过"],
  };
}
