import type { Rubric, RunMetrics } from "../shared/types.js";
import { BUILTIN_RUBRIC, evaluate } from "./rubric.js";

export function scoreRun(input: {
  reply: string;
  requiredTools: string[];
  metrics: RunMetrics;
  rubric?: Rubric;
}): { scores: Record<string, number>; tags: string[] } {
  return evaluate(input.rubric ?? BUILTIN_RUBRIC, input);
}
