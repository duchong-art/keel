# Keel

**玻璃盒 Agent 工作台** —— 一个把「Agent 跑起来之后会发生什么」全部摊开看的演示系统。

不做聊天机器人，不做第 N 个 RAG Demo。Keel 用四个虚构的客服工单当剧本，演示 Agent 工程里真正容易翻车的四件事：

1. **工具参数坏了怎么修** —— 模型吐出包在 Markdown 围栏里、带尾逗号的 JSON。运行时剥壳 → `JSON.parse` → AJV Schema 校验，不合法就把结构化错误交回模型，有界重试（最多 2 次），坏参数永远打不到后端。
2. **写操作怎么只发生一次** —— 唯一的写工具 `update_address` 带超时注入。超时重放使用运行时按 `runId + 工具名 + 参数` 派生的幂等键，命中缓存直接折叠，不让模型自己编键。
3. **没有证据的句子怎么拦住** —— 批评器不调用模型，只对照两类硬证据：工具返回里有没有这句话（无证据承诺）、用户禁词有没有出现（指令违反）。命中就把 span 标出来并强制修订。
4. **两次行为怎么裁决** —— 同一批工单跑严格/松散两套行为，逐项打分（主需、事实性、指令），并排 GSB 对比 + 人工归因备注，形成可复盘的评测闭环。
5. **历史案例怎么找回来** —— 评测结果写入 SQLite FTS5 全文索引（trigram 分词，中文短查询 LIKE 兜底），按关键词或失效标签检索历史批次案例，命中片段高亮，回归用例可一键定位。

## 快速开始

```bash
npm install
npm run dev        # API :8787 + Web :5173（/api 已代理）
```

打开 http://127.0.0.1:5173 ：

- **运行** —— 选工单、选剖面，SSE 实时播轨迹：校验失败、修复、超时、幂等折叠、批评、修订，按真实顺序出现。
- **评测** —— 一键重跑整批 strict vs loose，左右并排打分，投 GSB 票并记录分歧原因；检索框按关键词或失效标签全文召回历史案例。
- **工具** —— 三个工具的 JSON Schema 契约、本进程内的写入记录（播放 K-2033 后能看到被折叠的那次改址）。
- **怎么讲** —— 三分钟演示脚本和追问应答。

```bash
npm test           # node:test，覆盖修复器 / 批评器 / 工具层 / 运行时主链路 / FTS5 案例检索
npm run typecheck  # 前后端分别过 tsc --noEmit
```

## 接真实模型（可选）

顶栏「接入模型」填入任意 OpenAI 兼容接口（DeepSeek / Qwen / GPT 均可）的 Base URL、模型名和 API Key，切到「真实模型」剖面即可走同一套内核。Key 只存在于服务端进程内存，不落盘、不进仓库。未配置时该剖面会被服务端直接拒绝，演示不依赖任何外部服务。

## 架构

```
src/shared/types.ts     前后端共享的事件与指标契约
src/server/
  runtime.ts            主循环：plan → tool → validate → repair → critique → revise → reply
  repair.ts             剥壳 / JSON.parse / AJV 校验 / 结构化错误回灌
  critic.ts             规则批评器：证据核对 + 禁词核对（不调模型）
  tools.ts              三个工具：2 只读 + 1 幂等写（含超时注入）
  providers.ts          剧本模型（strict/loose，确定性）与 OpenAI 兼容 provider
  fixtures.ts           四个工单剧本，每个都有可复现的失败路径
  score.ts              三维打分 + 标签归因
  db.ts                 node:sqlite，runs / events / eval / votes 持久化
  search.ts             FTS5 案例检索：trigram 全文 + 短查询 LIKE 兜底 + bm25 排序
  index.ts              Hono API + SSE
web/src/                React 19 + Vite，四个页面，无 UI 框架
```

设计约束：

- **确定性优先** —— 演示剖面是脚本化的，失败路径每次可复现；真实模型接入后走完全相同的校验-修复-批评管线，不存在演示专用分支。
- **最小依赖** —— 后端只有 Hono + AJV + 内置 SQLite；前端零组件库。
- **轨迹即数据** —— 前端展示的每一步就是服务端存下的同一条 `TraceEvent`，评测分数由轨迹指标推导，不做两套账。

## 说明

工单、客户、订单号全部为虚构剧本，用于演示运行时机制，与任何真实业务无关。
