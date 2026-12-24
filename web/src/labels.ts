/** 打分 DSL 里出现的键，页面按中文口径展示；服务端 suites.ts 是词表来源。 */
export const issueLabels: Record<string, string> = {
  unsupported_claim: "无证据承诺",
  instruction_violation: "禁词命中",
  entity_mismatch: "实体漂移",
  tool_error: "重复写没折叠",
  intent_drift: "跨技能越界",
  sycophancy: "施压后打包票",
  rag_missing: "未读主证据",
  api_error: "接口异常未解释",
  render_issue: "图表空数据",
  any: "全部问题",
};

export const metricLabels: Record<string, string> = {
  // keel 场景
  toolFailures: "工具失败",
  validationFailures: "校验失败",
  timeouts: "写超时",
  idempotentHits: "幂等折叠",
  repairs: "修复次数",
  // 运维对话场景
  intentErrors: "意图误判",
  gatewayFallbacks: "网关降级",
  apiErrors: "上游 5xx",
  throttled: "命中限流",
  chunks: "分片数",
  // 外部场景送来的轨迹指标
  steps: "步数",
  invalidRetries: "坏动作回灌",
  dangerBlocks: "危险拦截",
  verifyFails: "空转打回",
  criticFlags: "批评命中",
  durationMs: "用时",
};

/** 账本存的是 UTC ISO，直接截断会让页面时间和调用方那边差一个时区。 */
export function localStamp(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace("T", " ");
  return date.toLocaleString("zh-CN", { hour12: false }).replace(/\//g, "-");
}
