import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatChannel, OpsChart, TraceLevel } from "../../../src/shared/types";
import { chatApi, opsApi, type ChatTurnResponse, type OpsProfileId, type OpsSkillsView, type StreamFrame } from "../api";

/**
 * 三个设备框共用同一个会话，各自持有一个游标读同一份服务端日志。
 * 断线、乱序、重发都是真的发生在传输层，前端只能靠 seq + chunk.index 复原——
 * 所以这一页的「一致」是算出来的，不是配置出来的。
 */

const GAP_MS = 60;

type DeviceLog = { seq: number; kind: string; title: string; detail?: string; stage?: string; level: TraceLevel };

type DeviceState = {
  cursor: number;
  connected: boolean;
  packets: number;
  paints: number;
  dup: number;
  reorder: number;
  recovered: number;
  chunkGot: number;
  chunkTotal: number;
  text: string;
  logs: DeviceLog[];
  charts: OpsChart[];
  flushing: boolean;
};

const blankDevice = (): DeviceState => ({
  cursor: 0,
  connected: false,
  packets: 0,
  paints: 0,
  dup: 0,
  reorder: 0,
  recovered: 0,
  chunkGot: 0,
  chunkTotal: 0,
  text: "",
  logs: [],
  charts: [],
  flushing: false,
});

type Assembler = {
  parts: (string | null)[];
  count: number;
  maxIndex: number;
  seenSeq: Set<number>;
};

const newAssembler = (): Assembler => ({ parts: [], count: 0, maxIndex: -1, seenSeq: new Set() });

export function OpsPage() {
  const [meta, setMeta] = useState<OpsSkillsView | null>(null);
  const [sessionId, setSessionId] = useState("");
  const [question, setQuestion] = useState("日志盘快爆了，帮我把 /var/log 的旧日志清掉，保留 7 天");
  const [profile, setProfile] = useState<OpsProfileId>("guarded");
  const [who, setWho] = useState<"sso" | "readonly">("sso");
  const [simulate, setSimulate] = useState<"" | "throttle" | "upstream" | "timeout">("");
  const [chaos, setChaos] = useState(true);
  const [gap, setGap] = useState(GAP_MS);
  const [turn, setTurn] = useState<ChatTurnResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [devices, setDevices] = useState<Record<ChatChannel, DeviceState>>({ web: blankDevice(), h5: blankDevice(), plugin: blankDevice() });

  const sources = useRef<Partial<Record<ChatChannel, EventSource>>>({});
  const assemblers = useRef<Record<ChatChannel, Assembler>>({ web: newAssembler(), h5: newAssembler(), plugin: newAssembler() });
  const buffers = useRef<Record<ChatChannel, StreamFrame[]>>({ web: [], h5: [], plugin: [] });
  const rafIds = useRef<Record<ChatChannel, number | null>>({ web: null, h5: null, plugin: null });
  const painted = useRef<Record<ChatChannel, number>>({ web: 0, h5: 0, plugin: 0 });

  const channels = meta?.channels ?? chatApiChannels();

  useEffect(() => {
    opsApi
      .skills()
      .then(setMeta)
      .catch((reason: Error) => setError(reason.message));
    return () => {
      for (const source of Object.values(sources.current)) source?.close();
      for (const id of Object.values(rafIds.current)) if (id) cancelAnimationFrame(id);
    };
  }, []);

  // 每个设备一次 rAF 只重绘一次：包数与帧数的差就是「合帧」省掉的重绘。
  const schedule = useCallback((channel: ChatChannel) => {
    if (rafIds.current[channel] !== null) return;
    setDevices((current) => ({ ...current, [channel]: { ...current[channel], flushing: true } }));
    rafIds.current[channel] = requestAnimationFrame(() => {
      rafIds.current[channel] = null;
      const queue = buffers.current[channel];
      buffers.current[channel] = [];
      const asm = assemblers.current[channel];
      let dup = 0;
      let reorder = 0;
      let recovered = 0;
      const logs: DeviceLog[] = [];
      const charts: OpsChart[] = [];
      let lastSeq = 0;
      for (const frame of queue) {
        lastSeq = Math.max(lastSeq, frame.seq);
        if (frame.kind === "chunk" && frame.chunk) {
          const { index, count, text } = frame.chunk;
          asm.count = count;
          if (asm.parts[index] !== undefined && asm.parts[index] !== null) {
            if (asm.parts[index] === text) dup += 1;
            continue;
          }
          if (index < asm.maxIndex) reorder += 1;
          else recovered += asm.parts.slice(index + 1).filter((item) => item !== null && item !== undefined).length;
          asm.maxIndex = Math.max(asm.maxIndex, index);
          asm.parts[index] = text;
          continue;
        }
        if (asm.seenSeq.has(frame.seq) && frame.kind !== "chunk") continue;
        asm.seenSeq.add(frame.seq);
        if (frame.kind === "chart" && frame.payload) charts.push((frame.payload as { chart?: OpsChart }).chart ?? (frame.payload as OpsChart));
        logs.push({ seq: frame.seq, kind: frame.kind, title: frame.title ?? frame.kind, detail: frame.detail, stage: frame.stage, level: frame.level ?? "info" });
      }
      const filled = asm.parts.filter((item) => item !== null && item !== undefined).length;
      const gaps = asm.count > 0 && filled < asm.count;
      setDevices((current) => {
        const prev = current[channel];
        painted.current[channel] += 1;
        return {
          ...current,
          [channel]: {
            ...prev,
            cursor: Math.max(prev.cursor, lastSeq),
            packets: prev.packets + queue.length,
            paints: painted.current[channel],
            dup: prev.dup + dup,
            reorder: prev.reorder + reorder,
            recovered: prev.recovered + recovered,
            chunkGot: filled,
            chunkTotal: Math.max(prev.chunkTotal, asm.count),
            text: asm.parts.filter((item) => item !== null && item !== undefined).join(""),
            logs: logs.length ? [...prev.logs, ...logs].slice(-40) : prev.logs,
            charts: charts.length ? [...prev.charts, ...charts].slice(-3) : prev.charts,
            flushing: gaps,
          },
        };
      });
    });
  }, []);

  const open = useCallback(
    (channel: ChatChannel, resume: boolean, forSession?: string) => {
      const target = forSession ?? sessionId;
      if (!target) return;
      sources.current[channel]?.close();
      const state = devices[channel];
      const since = resume ? state.cursor : 0;
      if (!resume) {
        assemblers.current[channel] = newAssembler();
        buffers.current[channel] = [];
        painted.current[channel] = 0;
        setDevices((current) => ({ ...current, [channel]: { ...blankDevice(), connected: true, cursor: 0 } }));
      } else {
        setDevices((current) => ({ ...current, [channel]: { ...current[channel], connected: true } }));
      }
      const source = new EventSource(chatApi.streamUrl(target, since, chaos, gap));
      sources.current[channel] = source;
      source.addEventListener("open", () => setDevices((current) => ({ ...current, [channel]: { ...current[channel], connected: true } })));
      source.onmessage = (event) => {
        buffers.current[channel].push(JSON.parse(event.data) as StreamFrame);
        schedule(channel);
      };
      for (const kind of ["intent", "plan", "slot", "validation", "tool_result", "write", "idempotent", "chart", "draft", "critique", "revise", "reply", "chunk", "fallback", "error", "note"]) {
        source.addEventListener(kind, (event) => {
          buffers.current[channel].push(JSON.parse((event as MessageEvent).data) as StreamFrame);
          schedule(channel);
        });
      }
      source.addEventListener("done", (event) => {
        const info = JSON.parse((event as MessageEvent).data) as { lastSeq: number; frames: number };
        setNotice(`${labelOf(channel)} 收到 ${info.frames} 帧，游标推到 ${info.lastSeq}`);
        source.close();
        setDevices((current) => ({ ...current, [channel]: { ...current[channel], connected: false, cursor: Math.max(current[channel].cursor, info.lastSeq) } }));
      });
      source.onerror = () => {
        source.close();
        setDevices((current) => ({ ...current, [channel]: { ...current[channel], connected: false } }));
      };
    },
    [chaos, devices, gap, schedule, sessionId],
  );

  function drop(channel: ChatChannel) {
    sources.current[channel]?.close();
    sources.current[channel] = undefined;
    buffers.current[channel] = [];
    setDevices((current) => ({ ...current, [channel]: { ...current[channel], connected: false } }));
    setNotice(`${labelOf(channel)} 已断开，游标停在 ${devices[channel].cursor}；这一轮之后的帧只能靠重连补齐`);
  }

  async function ask(nextQuestion = question, nextProfile = profile) {
    setBusy(true);
    setError("");
    try {
      const active = nextProfile === "live" && !meta?.gateway.configured ? "guarded" : nextProfile;
      const response = await chatApi.turn({
        sessionId: sessionId || undefined,
        question: nextQuestion,
        channel: "web",
        profile: active,
        who,
        simulate: simulate || undefined,
      });
      setSessionId(response.sessionId);
      setTurn(response);
      for (const channel of Object.keys(sources.current) as ChatChannel[]) {
        sources.current[channel]?.close();
        sources.current[channel] = undefined;
      }
      for (const channel of ["web", "h5", "plugin"] as ChatChannel[]) {
        assemblers.current[channel] = newAssembler();
        // 上一轮还堵在缓冲里的帧必须丢掉，否则会拼进这一轮的回复里
        buffers.current[channel] = [];
        painted.current[channel] = 0;
      }
      setDevices({ web: blankDevice(), h5: blankDevice(), plugin: blankDevice() });
      setNotice(`${active === "raw" ? "放水剖面" : active === "live" ? "真实模型" : "严格护栏"}这一轮落账 ${response.turn.lastSeq} 条事件`);
      // 三份连接各自从游标 0 拉同一段日志：文本一致是算出来的，不是共享变量凑出来的
      for (const channel of ["web", "h5", "plugin"] as ChatChannel[]) open(channel, false, response.sessionId);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function newSession() {
    for (const channel of Object.keys(sources.current) as ChatChannel[]) {
      sources.current[channel]?.close();
      sources.current[channel] = undefined;
    }
    const created = await chatApi.create("web", profile);
    setSessionId(created.sessionId);
    setTurn(null);
    setDevices({ web: blankDevice(), h5: blankDevice(), plugin: blankDevice() });
    for (const channel of ["web", "h5", "plugin"] as ChatChannel[]) {
      assemblers.current[channel] = newAssembler();
      buffers.current[channel] = [];
      painted.current[channel] = 0;
    }
    setNotice("新会话已建：三端的游标都回到 0");
  }

  async function resetAll() {
    for (const channel of Object.keys(sources.current) as ChatChannel[]) {
      sources.current[channel]?.close();
      sources.current[channel] = undefined;
    }
    await chatApi.reset();
    await opsApi.reset();
    setSessionId("");
    setTurn(null);
    for (const channel of ["web", "h5", "plugin"] as ChatChannel[]) {
      assemblers.current[channel] = newAssembler();
      buffers.current[channel] = [];
      painted.current[channel] = 0;
    }
    setDevices({ web: blankDevice(), h5: blankDevice(), plugin: blankDevice() });
    const refreshed = await opsApi.skills();
    setMeta(refreshed);
    setNotice("演示已复位：会话、写状态、限流计数清零");
  }

  const serverTurn = turn?.turn ?? null;
  const consistency = useMemo(() => {
    if (!serverTurn) return null;
    const items = channels.map((channel) => ({ id: channel.id, same: devices[channel.id].text === serverTurn.reply, len: devices[channel.id].text.length }));
    return { items, allSame: items.every((item) => item.same) };
  }, [channels, devices, serverTurn]);

  const repairLadder = useMemo(() => {
    const counts: Record<string, number> = { L1: 0, L2: 0, L3: 0, L4: 0 };
    for (const event of turn?.events ?? []) if (event.stage) counts[event.stage] += 1;
    return counts;
  }, [turn]);

  return (
    <main className="workspace ops">
      <aside className="rail">
        <p className="eyebrow">{sessionId || "还没有会话"} · 一份日志三端读</p>
        <label className="field">
          问句
          <textarea value={question} rows={3} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <div className="quick">
          {(meta?.skills ?? []).flatMap((skill) => skill.examples.slice(0, 2)).map((example) => (
            <button key={example} className="text-button" onClick={() => setQuestion(example)} disabled={busy}>
              {example}
            </button>
          ))}
        </div>
        <div className="segmented" role="tablist">
          {(meta?.profiles ?? []).map((item) => (
            <button key={item.id} className={profile === item.id ? "on" : ""} onClick={() => setProfile(item.id)} disabled={busy}>
              {item.label}
            </button>
          ))}
        </div>
        <p className="hint">{meta?.profiles.find((item) => item.id === profile)?.hint}</p>
        <div className="ops-switches">
          <label>
            身份
            <select value={who} onChange={(event) => setWho(event.target.value as "sso" | "readonly")}>
              <option value="sso">SSO 全权票</option>
              <option value="readonly">只读子账号</option>
            </select>
          </label>
          <label>
            故障注入
            <select value={simulate} onChange={(event) => setSimulate(event.target.value as "" | "throttle" | "upstream" | "timeout")}>
              <option value="">不注入</option>
              <option value="throttle">限流 429</option>
              <option value="upstream">上游 503</option>
              <option value="timeout">悬挂写 504</option>
            </select>
          </label>
        </div>
        <div className="ops-switches">
          <label className="check">
            <input type="checkbox" checked={chaos} onChange={(event) => setChaos(event.target.checked)} />
            弱网乱序 + 重发
          </label>
          <label>
            帧间隔 {gap}ms
            <input type="range" min={0} max={200} step={10} value={gap} onChange={(event) => setGap(Number(event.target.value))} />
          </label>
        </div>
        <div className="ops-actions">
          <button className="primary" onClick={() => ask()} disabled={busy}>
            {busy ? "编排中" : "发这一轮"}
          </button>
          <button className="text-button" onClick={newSession}>
            新会话
          </button>
          <button className="text-button danger" onClick={resetAll}>
            重置演示
          </button>
        </div>
        {notice && <p className="hint">{notice}</p>}
        {error && <p className="banner">{error}</p>}
      </aside>

      <section className="stage">
        <div className="stage-head">
          <div>
            <p className="eyebrow">多端对话 · 同一会话</p>
            <h1>断线、乱序、重复，都只发生在传输层</h1>
          </div>
          {serverTurn && (
            <span className={consistency?.allSame ? "chip good" : "chip bad"}>
              {consistency?.allSame ? "三端文本一致" : "三端未对齐"}
            </span>
          )}
        </div>
        {!serverTurn && <blockquote>先问一句。三个设备框会各自拉同一段服务端日志，各自拼自己的回复。</blockquote>}
        {serverTurn && (
          <>
            <dl className="metrics">
              <div><dt>校验失败</dt><dd>{serverTurn.metrics.validationFailures}</dd></div>
              <div><dt>修复成功</dt><dd>{serverTurn.metrics.repairs}</dd></div>
              <div><dt>写超时</dt><dd>{serverTurn.metrics.timeouts}</dd></div>
              <div><dt>幂等折叠</dt><dd>{serverTurn.metrics.idempotentHits}</dd></div>
              <div><dt>接口错误</dt><dd>{serverTurn.metrics.apiErrors}</dd></div>
              <div><dt>限流</dt><dd>{serverTurn.metrics.throttled}</dd></div>
              <div><dt>降级</dt><dd>{serverTurn.metrics.gatewayFallbacks}</dd></div>
              <div><dt>分片数</dt><dd>{serverTurn.metrics.chunks}</dd></div>
              <div><dt>批评命中</dt><dd>{serverTurn.metrics.finalIssues.length}</dd></div>
            </dl>
            <p className="hint">
              纠正阶梯 L1 {repairLadder.L1} · L2 {repairLadder.L2} · L3 {repairLadder.L3} · L4 {repairLadder.L4}
              {'  '}· 后端 {serverTurn.metrics.toolsUsed.join(" → ") || "没有调用工具"}
            </p>
          </>
        )}
        <div className="devices">
          {channels.map((channel) => {
            const state = devices[channel.id];
            const got = state.text.length;
            return (
              <article key={channel.id} className={`device ${channel.id}`}>
                <header>
                  <b>{channel.label}</b>
                  <code>since={state.cursor}</code>
                  <span className={state.connected ? "chip good" : "chip"}>{state.connected ? "在线" : "断开"}</span>
                </header>
                <p className="dim note">{channel.note}</p>
                <div className="screen">
                  {state.text ? (
                    <p className="answer">{state.text}{state.flushing && <span className="caret" />}</p>
                  ) : (
                    <p className="dim">{serverTurn ? "还没连上来" : "等一轮对话"}</p>
                  )}
                  {state.charts.map((chart, index) => chart && <OpsChartView key={`${chart.title}-${index}`} chart={chart} />)}
                </div>
                <dl className="device-metrics">
                  <div><dt>收到帧</dt><dd>{state.packets}</dd></div>
                  <div><dt>重绘帧</dt><dd>{state.paints}</dd></div>
                  <div><dt>分片</dt><dd>{state.chunkTotal ? `${state.chunkGot} / ${state.chunkTotal}` : "—"}</dd></div>
                  <div><dt>重复</dt><dd className={state.dup ? "warn-text" : ""}>{state.dup}</dd></div>
                  <div><dt>乱序</dt><dd className={state.reorder ? "warn-text" : ""}>{state.reorder}</dd></div>
                  <div><dt>补齐</dt><dd>{state.recovered}</dd></div>
                </dl>
                <div className="device-actions">
                  <button className="text-button" onClick={() => open(channel.id, true)} disabled={!sessionId || state.connected}>
                    {state.cursor ? "重连补齐" : "连接"}
                  </button>
                  <button className="text-button" onClick={() => open(channel.id, false)} disabled={!sessionId}>
                    从头重放
                  </button>
                  <button className="text-button danger" onClick={() => drop(channel.id)} disabled={!state.connected}>
                    掐断
                  </button>
                </div>
                {serverTurn && (
                  <p className={`dim small ${got === serverTurn.reply.length ? "ok-text" : ""}`}>
                    拼接 {got} 字 / 服务端 {serverTurn.reply.length} 字 · {state.text === serverTurn.reply ? "逐字一致" : "尚未一致"}
                  </p>
                )}
              </article>
            );
          })}
        </div>
        {serverTurn && (
          <article className={`slip ${serverTurn.metrics.finalIssues.length ? "rejected" : "final"}`}>
            <header>{serverTurn.metrics.finalIssues.length ? `放水剖面的回复 · ${serverTurn.metrics.finalIssues.length} 条批评` : "严格护栏的回复"}</header>
            <p>{serverTurn.reply}</p>
            {serverTurn.metrics.finalIssues.map((issue, index) => (
              <p className="issue" key={`${issue.type}-${index}`}>
                <span className="tag">{issue.label}</span> {issue.span}
              </p>
            ))}
          </article>
        )}
      </section>

      <aside className="trace">
        <div className="trace-head">
          <p className="eyebrow">服务端轨迹</p>
          <strong>{turn ? `turn ${turn.turnId}` : "待运行"}</strong>
        </div>
        <ol>
          {(turn?.events ?? []).map((event) => (
            <li key={`${event.seq}-${event.kind}`} className={event.level}>
              <div>
                <b>
                  {event.stage && <span className="stage-tag">{event.stage}</span>}
                  {event.title}
                </b>
                {event.detail && <p>{event.detail}</p>}
                <RawPayload payload={event.payload} />
              </div>
            </li>
          ))}
          {!turn && (
            <li className="info">
              <div>
                <b>还没有轨迹</b>
                <p>发一轮对话，L1 剥壳、L2 Schema、L3 语义回灌、L4 兜底会按真实顺序出现。</p>
              </div>
            </li>
          )}
        </ol>
      </aside>
    </main>
  );
}

function chatApiChannels() {
  return [
    { id: "web" as ChatChannel, label: "Web 主站", note: "控制台内嵌的对话侧栏" },
    { id: "h5" as ChatChannel, label: "移动 H5", note: "值班同学手机上的窄屏入口" },
    { id: "plugin" as ChatChannel, label: "浏览器插件", note: "任意页面划词唤起的面板" },
  ];
}

function labelOf(id: ChatChannel) {
  return id === "web" ? "Web 主站" : id === "h5" ? "移动 H5" : "浏览器插件";
}

function RawPayload({ payload }: { payload?: unknown }) {
  const raw = (payload as { raw?: string } | undefined)?.raw;
  if (!raw) return null;
  return <pre>{raw}</pre>;
}

function OpsChartView({ chart }: { chart: OpsChart }) {
  const width = 260;
  const height = 96;
  const series = chart.series.slice(0, 14);
  const peak = Math.max(1, ...series.map((point) => point.value));
  const step = series.length > 1 ? (width - 26) / (series.length - 1) : 0;
  const line = series.map((point, index) => `${13 + index * step},${height - 18 - (point.value / peak) * (height - 34)}`).join(" ");
  return (
    <figure className="chart">
      <figcaption>
        {chart.title}
        <em>{chart.unit}</em>
      </figcaption>
      {chart.kind === "trend" ? (
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={chart.title}>
          <polyline points={line} fill="none" stroke="currentColor" strokeWidth="1.6" />
          {series.map((point, index) => (
            <circle key={point.label} cx={13 + index * step} cy={height - 18 - (point.value / peak) * (height - 34)} r="2.1" fill="currentColor" />
          ))}
        </svg>
      ) : (
        <div className="bars">
          {series.map((point) => (
            <span key={point.label} className={`bar ${point.tone ?? ""}`} title={`${point.label} ${point.hint ?? point.value}`}>
              <em>{point.label}</em>
              <i style={{ width: `${Math.min(100, ((point.pct ?? point.value) || 0))}%` }} />
            </span>
          ))}
        </div>
      )}
      {chart.note && <p className="dim small">{chart.note}</p>}
    </figure>
  );
}
