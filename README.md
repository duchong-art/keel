# Keel

**玻璃盒 Agent 工作台** —— 一个把「Agent 跑起来之后会发生什么」全部摊开看的演示系统。

不做聊天机器人，不做第 N 个 RAG Demo。Keel 用一组虚构的客服工单当剧本（内置四个，用例页可 JSONL 扩充），演示 Agent 工程里真正容易翻车的十二件事：

1. **工具参数坏了怎么修** —— 模型吐出包在 Markdown 围栏里、带尾逗号的 JSON。运行时剥壳 → `JSON.parse` → AJV Schema 校验，不合法就把结构化错误交回模型，有界重试（最多 2 次），坏参数永远打不到后端。
2. **写操作怎么只发生一次** —— 唯一的写工具 `update_address` 带超时注入。超时重放使用运行时按 `runId + 工具名 + 参数` 派生的幂等键，命中缓存直接折叠，不让模型自己编键。
3. **没有证据的句子怎么拦住** —— 批评器不调用模型，只对照两类硬证据：工具返回里有没有这句话（无证据承诺）、用户禁词有没有出现（指令违反）。命中就把 span 标出来并强制修订。
4. **两次行为怎么裁决** —— 同一批工单跑严格/松散两套行为，逐项打分（主需、事实性、指令），并排 GSB 对比 + 人工归因备注，形成可复盘的评测闭环。
5. **历史案例怎么找回来** —— 评测结果写入 SQLite FTS5 全文索引（trigram 分词，中文短查询 LIKE 兜底），按关键词或失效标签检索历史批次案例，命中片段高亮，回归用例可一键定位。
6. **机器打分能不能信** —— 确认过的结果固化为金标集（分数 + 可审计依据），机器分与金标算 Cohen's Kappa 做一致性校准，分维度看分歧样本；批量跑测走并发池 + 令牌桶限流，结果一键导出 CSV，`scripts/eval_stats.py` 聚合出汇报指标。
7. **prompt 改动怎么验收** —— system prompt 与 rubric 一样版本化落库（append-only，模板带 `{forbidden}` 槽位注入工单禁词），线上/预发双端点可切，真实模型每次运行把「prompt 版本 + 端点 + 模型」钉进运行记录，发版前的预发跑测可回溯、可对比。
8. **一批失败该派给谁修** —— 归因看板不读打分时的标签快照，而是从已落库的 `metrics / reply / draft / scores` 现算：keel 10 类、tiller 8 类、ops 22 类，按生成层 / 规划层 / 执行层 / 修复层 / 渲染层排布，并把「真失效」与「护栏生效」分开计数；每类给出命中占比、命中均分相对全批的落差、剖面分布和最差的若干条下钻。改一次归因词表，历史批次立刻按新口径重排。
9. **别的 Agent 也能复用这套账本** —— rubric / 金标 / Kappa 抽成多场景评测内核（`/api/eval-core/*`）：每个场景自带 profile 词表、指标词表、失效类型和打分标签规则，批次与版本序列按场景隔离。姊妹项目 [Tiller](https://github.com/duchong-art/tiller)（浏览器操作 Agent）把轨迹指标推过来打分，自己的 `dangerBlocks / verifyFails` 与 Keel 的 `toolFailures / repairs` 互不污染，历史批次同样进 FTS5 检索与 CSV 导出。
10. **接口文档怎么变成工具** —— 运维侧只有一份 `ops/openapi.json`：解 `$ref`、把参数与请求体并成自包含 Schema、按 `x-keel-*` 标出写操作与危险级别、`x-error-codes` 反查错误码含义。Skill 不是提示词片段，而是「调哪几个 operation、按什么顺序、缺哪个槽位要追问」的声明（`skills.ts`），意图路由只能在这份声明里选。
11. **工具调用坏了怎么层层兜住** —— 四级纠正：L1 剥壳、L2 AJV Schema 校验、L3 把结构化错误与合法取值一起回灌给模型、L4 兜底（悬挂写按同一把幂等键重放、上游故障退缓存快照、修不好就认怂不编数据）。写操作的幂等键由 `runId + 工具名 + 参数` 派生后在运行时注入，模型看不见也改不了。
12. **三端怎么看到同一句话** —— 一轮事件落进 SQLite 后按游标外放成 SSE（`chat.ts`）：主线程用 `requestAnimationFrame` 合帧只重绘一次，断线用 `since=` 续传、乱序与重发按 seq 去重，Web / H5 / 插件三份连接各自拼接，文本一致是算出来的。鉴权与 `X-Request-Id` 透传到后端，模型网关按 primary → fallback → cache → refuse 降级，超时切缓存快照兜底。

## 快速开始

```bash
npm install
npm run dev        # API :8787 + Web :5173（/api 已代理）
python3 ops/app.py # 可选：运维后端的 HTTP 侧（:8799，只用标准库）；不启也能跑，默认走进程内镜像
```

打开 http://127.0.0.1:5173 ：

- **用例** —— 用例存在 SQLite 里，支持 JSONL 批量导入（逐行校验、坏行报行号）、启用/停用、删除导入用例；批量跑测自动覆盖全部启用用例。
- **运行** —— 选工单、选剖面，SSE 实时播轨迹：校验失败、修复、超时、幂等折叠、批评、修订，按真实顺序出现；「真实模型」剖面可选线上/预发端点与 prompt 版本，最终回复下方展示本次运行钉住的 prompt/端点/模型。
- **运维对话** —— 一个读契约的运维 Agent：问「哪台机器磁盘最危险」，看它从意图路由、编排、四级参数纠正、幂等写重放，到 SSE 分片在 Web / H5 / 插件三端各自拼接出同一份回复。可切 HTTP 后端或进程内镜像，可注入限流、上游故障、悬挂写。
- **Skill 契约** —— 一份 OpenAPI 文档怎么变成模型能调的 Tools：`$ref` 解引用、参数并成自包含 Schema、`x-keel-*` 标注写操作与危险级别，逐字段可倒推回接口文档；附错误码目录与 BFF 调用日志。
- **评测** —— 一键重跑整批 strict vs loose（并发池 + 令牌桶限流，批次记录用时/并发/限流参数），左右并排打分，投 GSB 票并记录分歧原因；每条结果可人工复核改分（机器分 + 人工分 + 理由构成审计链）；检索框按关键词或失效标签全文召回历史案例；右上角导出 CSV。
- **Rubric** —— 打分规则即配置：维度/档位/判定条件全部存库并版本化，改规则即出新版本；历史批次可用任意版本只读重算，逐条对比新旧分（人工覆盖的结果保留不重算）。
- **归因** —— 选中的最新批次直接出失效层次分布：哪层最烂、哪类最多、这类拖了多少分、点进去是哪几个用例；护栏类（幂等折叠、参数修复、批评后修订、高危拦截）单独用绿色标出来，只用来判断这套机制值不值得留成本。打分口径可切到该场景任意 rubric 版本重算：命中条数不动（归因只看轨迹指标），动的是每张层次卡的命中均分（同层多类命中只按一条用例计）、类别落差与下钻排序，页面同时回报这次重算到底改了几条机器分。
- **金标** —— 把确认过的结果标为金标（分数 + 依据），对最新批次执行校准：整体与分维度 Cohen's Kappa、一致率、分歧样本清单，Kappa 不达标先对齐口径再谈验收。
- **工具** —— 三个工具的 JSON Schema 契约、本进程内的写入记录（播放 K-2033 后能看到被折叠的那次改址）。
- **怎么讲** —— 三分钟演示脚本和追问应答。

```bash
npm test           # node:test，覆盖修复器 / 批评器 / 工具层 / 运行时主链路 / rubric 引擎 / 多场景评测内核 / prompt 版本库 / FTS5 案例检索 / 金标 Kappa / 批次归因 / 限流并发池 / 运维契约与错误码 / 运维编排四级纠正与幂等 / 多端 SSE 游标
npm run typecheck  # 前后端分别过 tsc --noEmit
```

## 接真实模型（可选）

顶栏「接入模型」填入任意 OpenAI 兼容接口（DeepSeek / Qwen / GPT 均可）的 Base URL、模型名和 API Key，切到「真实模型」剖面即可走同一套内核。Key 只存在于服务端进程内存，不落盘、不进仓库。未配置时该剖面会被服务端直接拒绝，演示不依赖任何外部服务。

设置抽屉另有独立的**预发端点**（预发 Base URL / 模型 / Key，未填模型名沿用线上）。运行页选「真实模型」后可切线上或预发，并从下拉里选任意 prompt 版本（最新版本即新会话默认）。system prompt 存库版本化：模板必须含 `{forbidden}` 占位符，运行时按工单禁词渲染；每条运行记录持久化「prompt 名 + 版本 + 端点」，改动没发版也能先在预发端点跑同一批工单当门禁。

## 多场景评测内核

Keel 除了给自己的 strict / loose / live 剖面打分，也作为外部 Agent 的打分服务。场景在 `src/server/suites.ts` 里声明，一个场景 = 一套 profile 词表 + 指标词表 + 失效类型 + 标签规则；`keel`、`tiller`、`ops` 内置，互不共享批次、金标与 rubric 版本序列。

```
GET    /api/eval-core/status          场景清单（词表 + 当前生效 rubric）
GET    /api/eval-core/rubrics?suite=  该场景的 rubric 版本列表
POST   /api/eval-core/rubrics         新建版本（谓词里的指标名按场景词表校验，越界即拒收）
POST   /api/eval-core/ingest          提交轨迹指标 + GSB 票 → 逐维打分入库（单批 ≤200 条）
GET    /api/eval-core/batch           取该场景最新或指定批次（含 rubric 与逐条分数）
PUT    /api/eval-core/gold            写金标（profile 必须在场景词表内，依据 2-200 字）
DELETE /api/eval-core/gold/:suite/:caseId/:profile
POST   /api/eval-core/calibrate       机器分 vs 金标 → Cohen's Kappa（整体 / 分维度 / 分歧清单）
POST   /api/eval-core/rescore         按任意版本只读重算，返回逐条新旧对比
GET    /api/attribution             批次归因看板（?suite=&batchId=&rubricId=）：层次分布 + 逐类命中数 / 占比 / 均分落差 / 剖面拆分 / 下钻明细；带 rubricId 即按该版本重算分数口径
```

调用方只管送指标，判定口径全在 rubric 里：

```bash
curl -X POST http://127.0.0.1:8787/api/eval-core/ingest \
  -H 'content-type: application/json' \
  -d '{"suite":"tiller","label":"tiller:demo","results":[{
        "caseId":"T1","profile":"grounded","reply":"地址已核对",
        "metrics":{"steps":3,"invalidRetries":0,"dangerBlocks":0,"verifyFails":0,"criticFlags":0},
        "issues":[]}]}'
```

外部提交的 `issues` 会随 `metrics.finalIssues` 落库，重算时批评结论与首次打分同源；GSB 票按 `G/S/B → left/same/right` 别名入库，Keel 侧的对比与检索不需要为场景特判。

### 运维对话场景（ops）

第三个场景就是本仓库的运维对话 Agent（磁盘水位 / 成本优化两个 Skill，见 `agent.ts` 与 `chat.ts`），顶栏场景切到「Keel · 运维对话 Agent」后，评测 / 归因 / Rubric / 金标四页照旧可用。profile 用 `guarded / raw / live`，指标词表 = `OpsMetrics` 的数值字段，内置口径四维：意图与工具选择 / 接地与证据 / 写操作安全与幂等 / 结论可用性。

档位门槛按实测口径定：写超时后带同一把幂等键重放并被折叠属护栏（只记标签，不压档），同一件事真落了两遍（批评器报 `tool_error`）才把写安全压到 0；`chunks` 与网关降级属传输层，只进归因的渲染层，不进质量维度——否则一次上游抖动就能把守规矩的一轮打成低分。

```bash
curl -X POST http://127.0.0.1:8787/api/eval-core/ingest \
  -H 'content-type: application/json' \
  -d '{"suite":"ops","label":"ops:cleanup","results":[{
        "caseId":"turn_9f2","title":"/data 快满了，帮我清理","profile":"guarded","model":"scripted:guarded",
        "reply":"已用 87%，约 6 天打满；清理任务已提交。","draft":"已为您提交清理任务。",
        "requiredTools":["get_disk_water_level","create_disk_cleanup"],
        "metrics":{"intentErrors":0,"validationFailures":0,"repairs":0,"toolFailures":0,
                   "timeouts":1,"idempotentHits":1,"apiErrors":0,"gatewayFallbacks":0,
                   "throttled":0,"chunks":41,"toolsUsed":["get_disk_water_level","create_disk_cleanup"]},
        "issues":[]}]}'
```

`issues` 就传批评器在终稿上留下的那批（`metrics.finalIssues`）；`chunks` 取会话层落账的值，别用编排返回的 `result.metrics`——那份恒为 0，归因里「分片与终稿对不上」会天天误报。`evalcore.ts` 的 `opsTurnToIngest(turn, { profile, requiredTools })` 就是这个 body 的形状，可直接复用。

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
  openapi.ts            运维契约：解 `$ref`、参数并成自包含 Tool Schema、读 `x-keel-*` 与 `x-error-codes`
  skills.ts             Skill 声明：调哪几个 operation、按什么顺序、缺哪个槽位要追问（不是提示词片段）
  agent.ts              运维编排：意图路由 → 计划 → L1 剥壳 / L2 Schema / L3 语义回灌 / L4 兜底 → 幂等键注入 → 批评复查
  opsclient.ts          BFF：错误码映射、鉴权与 `X-Request-Id` 透传、健康卡聚合、缓存兜底、限流退避
  opslocal.ts           进程内镜像：与 `ops/app.py` 读同一份 data.json，两条链路的错误码逐条可比
  gateway.ts            模型网关：协议适配 + 熔断 + 回复缓存，primary → fallback → cache → refuse
  chat.ts               多端会话层：同一份落库事件按游标外放成 SSE（可乱序重发），三端各自拼接
  score.ts              打分入口：委托当前生效的 rubric 版本
  suites.ts             评测场景词表：profile / 指标 / 失效类型 / 标签规则（keel / tiller / ops 各一套）
  evalcore.ts           对外评测内核：状态、批次、ingest 打分、金标、校准、重算（按 suite 隔离，含 ops 一轮 → ingest 入参）
  rubric.ts             rubric 引擎：判定条件 DSL + 严重度映射 + 版本化落库 + 批次只读重算
  prompts.ts            system prompt 版本库：append-only 落库 + {forbidden} 模板渲染
  attribution.ts        批次归因引擎：按场景词表选类别，从落库指标现算层次分布与下钻（不落库）
  gold.ts               金标集落库 + Cohen's Kappa 一致性校准（整体 / 分维度 / 分歧清单）
  queue.ts              TokenBucket 令牌桶 + 并发池：批量跑测限流调度
  settings.ts           线上 / 预发双端点配置（内存态，Key 不落盘）+ resolveEndpoint
  db.ts                 node:sqlite，runs / events / eval / votes / rubrics / prompts / gold 持久化
  search.ts             FTS5 案例检索：trigram 全文 + 短查询 LIKE 兜底 + bm25 排序
  index.ts              Hono API + SSE（含金标/校准/评测 CSV 导出、运维契约与多端会话路由）
ops/                    演示用云运维后端：openapi.json（唯一契约）+ app.py（:8799，仅标准库）+ data.json（虚构数据）
web/src/                React 19 + Vite，十个页面，无 UI 框架
scripts/eval_stats.py   拉取导出 CSV 聚合维度均分 / 通过率 / 失效标签 Top（Python 报表侧）
```

设计约束：

- **确定性优先** —— 演示剖面是脚本化的，失败路径每次可复现；真实模型接入后走完全相同的校验-修复-批评管线，不存在演示专用分支。
- **最小依赖** —— 后端只有 Hono + AJV + 内置 SQLite；前端零组件库。
- **轨迹即数据** —— 前端展示的每一步就是服务端存下的同一条 `TraceEvent`，评测分数由轨迹指标推导，不做两套账。

## 说明

工单、客户、订单号全部为虚构剧本，用于演示运行时机制，与任何真实业务无关。
