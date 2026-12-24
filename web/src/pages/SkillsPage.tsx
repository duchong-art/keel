import { useEffect, useState } from "react";
import type { OpsAggregate, OpsSpecView, OpsStatus, ToolSpec } from "../../../src/shared/types";
import { opsApi, type OpsCallRow, type OpsSkillsView } from "../api";

/**
 * Skill 不是提示词片段，是「这份契约里哪几个 operation、按什么顺序调、缺哪个槽位要追问」的声明。
 * 这一页把 OpenAPI → Tools 的转换摊开看：模型看见的每个字段都能倒推回接口文档的某一行。
 */

export function SkillsPage() {
  const [meta, setMeta] = useState<OpsSkillsView | null>(null);
  const [spec, setSpec] = useState<OpsSpecView | null>(null);
  const [status, setStatus] = useState<OpsStatus | null>(null);
  const [calls, setCalls] = useState<OpsCallRow[]>([]);
  const [writes, setWrites] = useState<{ key: string; receipt: Record<string, unknown> }[]>([]);
  const [picked, setPicked] = useState("i-hz-log-03");
  const [health, setHealth] = useState<OpsAggregate | null>(null);
  const [aggregateCalls, setAggregateCalls] = useState<OpsCallRow[]>([]);
  const [ask, setAsk] = useState("杭州这边哪台机器磁盘最危险？");
  const [intent, setIntent] = useState<{ skill: string | null; slots: Record<string, string>; confidence: number; note: string } | null>(null);
  const [openTool, setOpenTool] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  function refreshLog() {
    opsApi
      .log()
      .then((log) => {
        setCalls(log.calls);
        setWrites(log.writes);
      })
      .catch(() => undefined);
  }

  useEffect(() => {
    Promise.all([opsApi.skills(), opsApi.spec(), opsApi.status()])
      .then(([skillsView, specView, statusView]) => {
        setMeta(skillsView);
        setSpec(specView);
        setStatus(statusView.status);
      })
      .catch((reason: Error) => setError(reason.message));
    refreshLog();
  }, []);

  async function probe() {
    setBusy("probe");
    try {
      setStatus(await opsApi.probeBackend());
      refreshLog();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function switchTransport(via: "http" | "local") {
    setBusy(`transport:${via}`);
    try {
      setStatus(await opsApi.setTransport(via));
      refreshLog();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function aggregate() {
    setBusy("aggregate");
    setError("");
    try {
      const out = await opsApi.aggregate(picked);
      setHealth(out.health);
      setAggregateCalls(out.calls);
      refreshLog();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function runIntent() {
    setBusy("intent");
    try {
      setIntent(await opsApi.intent(ask));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function reset() {
    await opsApi.reset();
    const refreshed = await opsApi.skills();
    setMeta(refreshed);
    setStatus(refreshed.status);
    setHealth(null);
    setWrites([]);
    refreshLog();
  }

  const toolByName = new Map<string, ToolSpec>((spec?.tools ?? []).map((tool) => [tool.name, tool]));

  return (
    <main className="workspace skills">
      <section className="stage">
        <div className="stage-head">
          <div>
            <p className="eyebrow">{spec ? `${spec.title} · ${spec.version}` : "契约未加载"}</p>
            <h1>接口文档就是工具定义</h1>
          </div>
          <span className={status?.transport === "http" ? "chip good" : "chip warn"}>
            {status ? (status.transport === "http" ? "HTTP 后端" : "进程内镜像") : "未连接"}
          </span>
        </div>
        <p className="lede">
          后端只有一份 OpenAPI 文档。解引用 <code>$ref</code>、把参数与请求体并进一个自包含 Schema、按 <code>x-keel-*</code> 标注写操作与危险级别，
          全部发生在一处；Python 服务和进程内镜像读同一份 data.json，所以两条链路的错误码可以逐条对比。
        </p>
        {error && <p className="banner">{error}</p>}

        <div className="link-panel">
          <div className="segmented" role="tablist">
            <button className={status?.transport === "http" ? "on" : ""} onClick={() => switchTransport("http")} disabled={busy.startsWith("transport")}>
              走 HTTP
            </button>
            <button className={status?.transport === "local" ? "on" : ""} onClick={() => switchTransport("local")} disabled={busy.startsWith("transport")}>
              走进程内镜像
            </button>
            <button className="text-button" onClick={probe} disabled={busy === "probe"}>
              探活并重读契约
            </button>
            <button className="text-button danger" onClick={reset}>
              重置演示
            </button>
          </div>
          <p className="hint">
            {status?.detail} · 检查于 {status ? new Date(status.checkedAt).toLocaleTimeString("zh-CN", { hour12: false }) : "—"} · 契约 {status?.operations} 个
            operation / {status?.errorCodes.length} 个错误码
          </p>
          <p className="hint">
            模型网关：{meta?.gateway.configured ? "已接入真实端点" : "未配密钥，真实模型剖面自动退回剧本模型"}
            {meta?.gateway.state ? ` · 熔断 ${meta.gateway.state}` : ""}
            {typeof meta?.gateway.hits === "number" ? ` · 回复缓存命中 ${meta.gateway.hits}` : ""}
          </p>
        </div>

        <h2>Skill 声明</h2>
        <div className="skill-grid">
          {(meta?.skills ?? []).map((skill) => (
            <article key={skill.id}>
              <header>
                <b>{skill.title}</b>
                <code>{skill.id}</code>
              </header>
              <p>{skill.summary}</p>
              <ol className="steps">
                {skill.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <div className="chips">
                {skill.operations.map((operation) => {
                  const tool = [...toolByName.values()].find((item) => item.operationId === operation);
                  return (
                    <button key={operation} className={tool?.write ? "chip bad" : "chip"} onClick={() => setOpenTool(tool?.name ?? "")} title={tool?.path}>
                      {tool?.name ?? operation}
                      {tool?.write ? " · 写" : ""}
                    </button>
                  );
                })}
              </div>
              <p className="dim small">{skill.slots.map((slot) => `${slot.name}：${slot.ask}`).join(" ／ ")}</p>
              {skill.danger && <p className="issue"><span className="tag">高危</span> {skill.danger}</p>}
            </article>
          ))}
        </div>

        <h2>意图路由</h2>
        <div className="intent-row">
          <input value={ask} onChange={(event) => setAsk(event.target.value)} />
          <button className="primary" onClick={runIntent} disabled={busy === "intent"}>
            只跑意图
          </button>
        </div>
        {intent && (
          <p className="hint">
            {intent.skill ? <span className="chip good">{intent.skill}</span> : <span className="chip bad">未命中</span>} 置信度{" "}
            {intent.confidence.toFixed(2)} · 槽位 {Object.keys(intent.slots).length ? JSON.stringify(intent.slots) : "无"} · {intent.note}
          </p>
        )}

        <h2>契约体检</h2>
        {spec?.problems.length ? (
          <ul className="problems">
            {spec.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        ) : (
          <p className="hint">没有告警：每个 operation 都有 operationId、工具名唯一、且都声明了 x-error-codes。</p>
        )}
      </section>

      <aside className="spec-rail">
        <div className="trace-head">
          <p className="eyebrow">Tools</p>
          <strong>{spec?.tools.length ?? 0} 个</strong>
        </div>
        <div className="tool-list">
          {(spec?.tools ?? []).map((tool) => (
            <article key={tool.name} className={openTool === tool.name ? "open" : ""}>
              <header onClick={() => setOpenTool(openTool === tool.name ? "" : tool.name)}>
                <b>{tool.title}</b>
                <code>{tool.name}</code>
                {tool.write && <span className="tag">写</span>}
              </header>
              {openTool === tool.name && (
                <>
                  <p className="dim small">{tool.description}</p>
                  <p className="small">
                    {tool.method} {tool.path}
                  </p>
                  <table className="param-table">
                    <tbody>
                      {(spec?.operations.find((item) => item.tool === tool.name)?.params ?? []).map((param) => (
                        <tr key={param.name}>
                          <td><code>{param.name}</code></td>
                          <td>{param.in}</td>
                          <td>{param.required ? "必填" : "可选"}</td>
                          <td>{param.type}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {tool.injected?.length && <p className="small">运行时注入（模型看不见）：<code>{tool.injected.join("、")}</code></p>}
                  {!!tool.errors?.length && (
                    <p className="small">
                      错误码：{tool.errors.map((item) => item.code).join(" / ")}
                    </p>
                  )}
                  <pre>{JSON.stringify(tool.schema, null, 2)}</pre>
                </>
              )}
            </article>
          ))}
        </div>

        <div className="trace-head">
          <p className="eyebrow">错误码目录</p>
          <strong>{spec?.errors.length ?? 0} 条</strong>
        </div>
        <ul className="error-list">
          {(spec?.errors ?? []).map((item) => (
            <li key={item.code}>
              <b>
                {item.code} <span className="dim">{item.httpStatus}</span>
              </b>
              <p>{item.meaning}</p>
              <p className="dim small">{item.hint}</p>
            </li>
          ))}
        </ul>
      </aside>

      <aside className="trace">
        <div className="trace-head">
          <p className="eyebrow">BFF 聚合与调用日志</p>
          <strong>{calls.length} 次</strong>
        </div>
        <div className="aggregate">
          <input value={picked} onChange={(event) => setPicked(event.target.value)} />
          <button onClick={aggregate} disabled={busy === "aggregate"}>
            拼一张卡
          </button>
        </div>
        {health && (
          <div className="health-card">
            <b>{[health.name || health.instanceId, health.spec, health.regionId].filter(Boolean).join(" · ")}</b>
            <p className="dim small">
              负责人 {health.owner} · 快照 {health.snapshotAt} · 取自 {health.fetchedVia.join("+")}
              {health.mounts.some((mount) => (mount as Record<string, unknown>).stale) ? " · 含陈旧标记" : ""}
            </p>
            <ul className="mounts">
              {health.mounts.map((mount) => {
                const item = mount as Record<string, number | string | null>;
                const pct = Number(item.usedPct ?? 0);
                return (
                  <li key={String(item.mount)}>
                    <span className={`meter ${pct >= 90 ? "bad" : pct >= 75 ? "warn" : "ok"}`}>
                      <i style={{ width: `${Math.min(100, pct)}%` }} />
                    </span>
                    <code>{item.mount}</code>
                    <em>
                      {pct}% · {item.daysToFull ?? "不会"} 天打满
                    </em>
                  </li>
                );
              })}
            </ul>
            {health.bill && (
              <p className="small">
                本月账单 <b>{Math.round(Number(health.bill.amount ?? 0))}</b> 元
              </p>
            )}
            {health.idle && (
              <p className="small">
                闲置建议 <b>{String((health.idle as Record<string, unknown>).action)}</b> · 可省{" "}
                {String((health.idle as Record<string, unknown>).saveCost)} 元/月
              </p>
            )}
            {health.notes.map((note) => (
              <p className="issue" key={note}>
                <span className="tag">note</span> {note}
              </p>
            ))}
          </div>
        )}
        <ol className="calls">
          {aggregateCalls.length > 0 && (
            <li className="info">
              <div>
                <b>刚才这一张卡用了 {aggregateCalls.length} 次调用</b>
                <p>{aggregateCalls.map((row) => `${row.operationId} ${row.ms}ms ${row.requestId.slice(0, 8)}`).join(" ｜ ")}</p>
              </div>
            </li>
          )}
          {calls.map((row) => (
            <li key={`${row.at}-${row.operationId}-${row.requestId}`} className={row.ok ? "ok" : row.stale ? "warn" : "bad"}>
              <div>
                <b>
                  {row.operationId} {row.code && <span className="stage-tag">{row.code}</span>}
                </b>
                <p>
                  {row.via} · {row.ms}ms · rid {row.requestId.slice(0, 8)}
                  {row.stale ? " · 缓存快照" : ""}
                </p>
              </div>
            </li>
          ))}
          {!calls.length && (
            <li className="info">
              <div>
                <b>还没有调用</b>
                <p>聚合一张健康卡，或去「运维对话」跑一轮，这里会带上后端返回的 X-Request-Id。</p>
              </div>
            </li>
          )}
        </ol>
        {!!writes.length && (
          <>
            <div className="trace-head">
              <p className="eyebrow">写操作台账</p>
              <strong>{writes.length}</strong>
            </div>
            <ul className="writes">
              {writes.map((write) => (
                <li key={write.key}>
                  <code>{write.key.slice(0, 14)}</code>
                  <span>{JSON.stringify(write.receipt)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </aside>
    </main>
  );
}
