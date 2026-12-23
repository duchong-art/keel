# Keel

**玻璃盒 Agent 工作台** —— 一个把「Agent 跑起来之后会发生什么」全部摊开看的演示系统。

不做聊天机器人，不做第 N 个 RAG Demo。Keel 用一组虚构的客服工单当剧本（内置四个，用例页可 JSONL 扩充），演示 Agent 工程里真正容易翻车的七件事：

1. **工具参数坏了怎么修** —— 模型吐出包在 Markdown 围栏里、带尾逗号的 JSON。运行时剥壳 → `JSON.parse` → AJV Schema 校验，不合法就把结构化错误交回模型，有界重试（最多 2 次），坏参数永远打不到后端。
2. **写操作怎么只发生一次** —— 唯一的写工具 `update_address` 带超时注入。超时重放使用运行时按 `runId + 工具名 + 参数` 派生的幂等键，命中缓存直接折叠，不让模型自己编键。
3. **没有证据的句子怎么拦住** —— 批评器不调用模型，只对照两类硬证据：工具返回里有没有这句话（无证据承诺）、用户禁词有没有出现（指令违反）。命中就把 span 标出来并强制修订。
4. **两次行为怎么裁决** —— 同一批工单跑严格/松散两套行为，逐项打分（主需、事实性、指令），并排 GSB 对比 + 人工归因备注，形成可复盘的评测闭环。
5. **历史案例怎么找回来** —— 评测结果写入 SQLite FTS5 全文索引（trigram 分词，中文短查询 LIKE 兜底），按关键词或失效标签检索历史批次案例，命中片段高亮，回归用例可一键定位。
6. **机器打分能不能信** —— 确认过的结果固化为金标集（分数 + 可审计依据），机器分与金标算 Cohen's Kappa 做一致性校准，分维度看分歧样本；批量跑测走并发池 + 令牌桶限流，结果一键导出 CSV，`scripts/eval_stats.py` 聚合出汇报指标。
7. **prompt 改动怎么验收** —— system prompt 与 rubric 一样版本化落库（append-only，模板带 `{forbidden}` 槽位注入工单禁词），线上/预发双端点可切，真实模型每次运行把「prompt 版本 + 端点 + 模型」钉进运行记录，发版前的预发跑测可回溯、可对比。

## 快速开始

```bash
npm install
npm run dev        # API :8787 + Web :5173（/api 已代理）
```

打开 http://127.0.0.1:5173 ：

- **用例** —— 用例存在 SQLite 里，支持 JSONL 批量导入（逐行校验、坏行报行号）、启用/停用、删除导入用例；批量跑测自动覆盖全部启用用例。
- **运行** —— 选工单、选剖面，SSE 实时播轨迹：校验失败、修复、超时、幂等折叠、批评、修订，按真实顺序出现；「真实模型」剖面可选线上/预发端点与 prompt 版本，最终回复下方展示本次运行钉住的 prompt/端点/模型。
- **评测** —— 一键重跑整批 strict vs loose（并发池 + 令牌桶限流，批次记录用时/并发/限流参数），左右并排打分，投 GSB 票并记录分歧原因；每条结果可人工复核改分（机器分 + 人工分 + 理由构成审计链）；检索框按关键词或失效标签全文召回历史案例；右上角导出 CSV。
- **Rubric** —— 打分规则即配置：维度/档位/判定条件全部存库并版本化，改规则即出新版本；历史批次可用任意版本只读重算，逐条对比新旧分（人工覆盖的结果保留不重算）。
- **金标** —— 把确认过的结果标为金标（分数 + 依据），对最新批次执行校准：整体与分维度 Cohen's Kappa、一致率、分歧样本清单，Kappa 不达标先对齐口径再谈验收。
- **工具** —— 三个工具的 JSON Schema 契约、本进程内的写入记录（播放 K-2033 后能看到被折叠的那次改址）。
- **怎么讲** —— 三分钟演示脚本和追问应答。

```bash
npm test           # node:test，覆盖修复器 / 批评器 / 工具层 / 运行时主链路 / rubric 引擎 / prompt 版本库 / FTS5 案例检索 / 金标 Kappa / 限流并发池
npm run typecheck  # 前后端分别过 tsc --noEmit
```

## 接真实模型（可选）

顶栏「接入模型」填入任意 OpenAI 兼容接口（DeepSeek / Qwen / GPT 均可）的 Base URL、模型名和 API Key，切到「真实模型」剖面即可走同一套内核。Key 只存在于服务端进程内存，不落盘、不进仓库。未配置时该剖面会被服务端直接拒绝，演示不依赖任何外部服务。

设置抽屉另有独立的**预发端点**（预发 Base URL / 模型 / Key，未填模型名沿用线上）。运行页选「真实模型」后可切线上或预发，并从下拉里选任意 prompt 版本（最新版本即新会话默认）。system prompt 存库版本化：模板必须含 `{forbidden}` 占位符，运行时按工单禁词渲染；每条运行记录持久化「prompt 名 + 版本 + 端点」，改动没发版也能先在预发端点跑同一批工单当门禁。

## 架构

```
src/shared/types.ts     前后端共享的事件与指标契约
src/server/
  cases.ts              用例库：SQLite 持久化 + JSONL 导入校验 + 启用/停用/删除
  runtime.ts            主循环：plan → tool → validate → repair → critique → revise → reply
  repair.ts             剥壳 / JSON.parse / AJV 校验 / 结构化错误回灌
  critic.ts             规则批评器：证据核对 + 禁词核对（不调模型）
  tools.ts              三个工具：2 只读 + 1 幂等写（含超时注入）
  providers.ts          剧本模型（strict/loose，确定性）与 OpenAI 兼容 provider
  fixtures.ts           内置工单剧本，每个都有可复现的失败路径（用例页可 JSONL 扩充）
  score.ts              打分入口：委托当前生效的 rubric 版本
  rubric.ts             rubric 引擎：判定条件 DSL + 严重度映射 + 版本化落库 + 批次只读重算
  prompts.ts            system prompt 版本库：append-only 落库 + {forbidden} 模板渲染
  gold.ts               金标集落库 + Cohen's Kappa 一致性校准（整体 / 分维度 / 分歧清单）
  queue.ts              TokenBucket 令牌桶 + 并发池：批量跑测限流调度
  settings.ts           线上 / 预发双端点配置（内存态，Key 不落盘）+ resolveEndpoint
  db.ts                 node:sqlite，runs / events / eval / votes / rubrics / prompts / gold 持久化
  search.ts             FTS5 案例检索：trigram 全文 + 短查询 LIKE 兜底 + bm25 排序
  index.ts              Hono API + SSE（含金标/校准/评测 CSV 导出路由）
web/src/                React 19 + Vite，七个页面，无 UI 框架
scripts/eval_stats.py   拉取导出 CSV 聚合维度均分 / 通过率 / 失效标签 Top（Python 报表侧）
```

设计约束：

- **确定性优先** —— 演示剖面是脚本化的，失败路径每次可复现；真实模型接入后走完全相同的校验-修复-批评管线，不存在演示专用分支。
- **最小依赖** —— 后端只有 Hono + AJV + 内置 SQLite；前端零组件库。
- **轨迹即数据** —— 前端展示的每一步就是服务端存下的同一条 `TraceEvent`，评测分数由轨迹指标推导，不做两套账。

## 说明

工单、客户、订单号全部为虚构剧本，用于演示运行时机制，与任何真实业务无关。
