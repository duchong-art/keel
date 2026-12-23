import { useEffect, useMemo, useRef, useState } from "react";
import type { Profile, PromptVersion, SettingsView, TicketDetail, TraceEvent } from "../../../src/shared/types";
import { getPrompts, getSettings, getTicket, getTickets, saveSettings, streamRun, type TicketCard } from "../api";
import { Marked } from "../mark";

const profiles: { id: Profile; label: string; hint: string }[] = [
  { id: "strict", label: "严格演示", hint: "坏参数会修好，空口承诺会被删掉" },
  { id: "loose", label: "松散对照", hint: "同一工单，修复和修订都放水" },
  { id: "live", label: "真实模型", hint: "走同一套内核，模型换成你的接口" },
];

type RunEnv = "prod" | "pre";

export function RunPage() {
  const [tickets, setTickets] = useState<TicketCard[]>([]);
  const [selected, setSelected] = useState("K-1842");
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [reply, setReply] = useState("");
  const [profile, setProfile] = useState<Profile>("strict");
  const [env, setEnv] = useState<RunEnv>(() => (localStorage.getItem("keel-run-env") === "pre" ? "pre" : "prod"));
  const [prompts, setPrompts] = useState<PromptVersion[]>([]);
  const [promptId, setPromptId] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [draftKey, setDraftKey] = useState({ baseUrl: "", model: "", apiKey: "", preBaseUrl: "", preModel: "", preApiKey: "" });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    getTickets().then(setTickets).catch((reason: Error) => setError(reason.message));
    getSettings().then(setSettings).catch(() => undefined);
    getPrompts()
      .then((data) => {
        setPrompts(data.prompts);
        const saved = data.prompts.find((item) => item.id === localStorage.getItem("keel-run-prompt"))?.id;
        setPromptId(saved ?? data.prompts[0]?.id ?? "");
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    let ignore = false;
    setError("");
    getTicket(selected)
      .then((next) => {
        if (ignore) return;
        setDetail(next);
        setEvents(next.events);
        setReply(next.run?.reply ?? "");
      })
      .catch((reason: Error) => {
        if (!ignore) setError(reason.message);
      });
    return () => {
      ignore = true;
    };
  }, [selected]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const draft = useMemo(() => {
    const event = [...events].reverse().find((item) => item.type === "draft");
    const payload = event?.payload as { text?: string; issues?: { span: string }[] } | undefined;
    return { text: payload?.text ?? "", spans: payload?.issues?.map((issue) => issue.span) ?? [] };
  }, [events]);

  const metrics = detail && events === detail.events ? detail.run?.metrics : null;
  const liveMetrics = useMemo(() => summarize(events), [events]);
  const shownMetrics = metrics ?? liveMetrics;

  async function play(nextProfile = profile) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setError("");
    setEvents([]);
    setReply("");
    try {
      await streamRun(
        selected,
        nextProfile,
        (event, data) => {
          if (event === "trace") {
            setEvents((current) => [...current, data as TraceEvent]);
          }
          if (event === "token") {
            const token = data as { text: string };
            setReply((current) => current + token.text);
          }
          if (event === "done") {
            getTicket(selected).then((next) => {
              setDetail(next);
              setEvents(next.events);
              setReply(next.run?.reply ?? "");
            });
          }
        },
        controller.signal,
        nextProfile === "live" ? { env, promptId: promptId || undefined } : undefined,
      );
    } catch (reason) {
      if ((reason as Error).name !== "AbortError") setError((reason as Error).message);
    } finally {
      setStreaming(false);
    }
  }

  async function persistSettings() {
    const next = await saveSettings(draftKey);
    setSettings(next);
    setSettingsOpen(false);
  }

  return (
    <main className="workspace">
      <aside className="rail">
        <p className="eyebrow">{tickets.length} 张工单，同一套运行时</p>
        {tickets.map((ticket) => (
          <button
            key={ticket.id}
            className={ticket.id === selected ? "case active" : "case"}
            onClick={() => setSelected(ticket.id)}
          >
            <span>{ticket.id}</span>
            <strong>{ticket.title}</strong>
            <em>{ticket.stake}</em>
          </button>
        ))}
      </aside>

      <section className="stage">
        {detail && (
          <>
            <div className="stage-head">
              <div>
                <p className="eyebrow">
                  {detail.ticket.id} · {detail.ticket.customer}
                </p>
                <h1>{detail.ticket.title}</h1>
              </div>
              <button className="text-button" onClick={() => {
                setDraftKey({
                  baseUrl: settings?.baseUrl ?? "",
                  model: settings?.model ?? "",
                  apiKey: "",
                  preBaseUrl: settings?.preBaseUrl ?? "",
                  preModel: settings?.preModel ?? "",
                  preApiKey: "",
                });
                setSettingsOpen(true);
              }}>
                {settings?.hasKey ? "模型已接入" : "接入模型"}
              </button>
            </div>
            <blockquote>{detail.ticket.body}</blockquote>
            <div className="controls">
              <div className="segmented" role="tablist">
                {profiles.map((item) => (
                  <button
                    key={item.id}
                    className={profile === item.id ? "on" : ""}
                    onClick={() => setProfile(item.id)}
                    disabled={streaming}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button className="primary" onClick={() => play()} disabled={streaming}>
                {streaming ? "正在跑" : "播放这次运行"}
              </button>
            </div>
            <p className="hint">{profiles.find((item) => item.id === profile)?.hint}</p>
            {profile === "live" && (
              <div className="live-opts">
                <div className="segmented" role="tablist">
                  <button
                    className={env === "prod" ? "on" : ""}
                    onClick={() => {
                      setEnv("prod");
                      localStorage.setItem("keel-run-env", "prod");
                    }}
                    disabled={streaming}
                  >
                    线上端点
                  </button>
                  <button
                    className={env === "pre" ? "on" : ""}
                    onClick={() => {
                      setEnv("pre");
                      localStorage.setItem("keel-run-env", "pre");
                    }}
                    disabled={streaming}
                  >
                    预发端点
                  </button>
                </div>
                <label className="rubric-pick">
                  <span>prompt 版本</span>
                  <select
                    value={promptId}
                    onChange={(event) => {
                      setPromptId(event.target.value);
                      localStorage.setItem("keel-run-prompt", event.target.value);
                    }}
                    disabled={streaming}
                  >
                    {prompts.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} v{item.version}
                      </option>
                    ))}
                  </select>
                </label>
                {env === "pre" && settings && !settings.hasPreKey && (
                  <em className="dim">预发端点还没配 baseUrl/密钥，先在右上“接入模型”里填</em>
                )}
              </div>
            )}
            {error && <p className="banner">{error}</p>}
            <dl className="metrics">
              <div><dt>校验失败</dt><dd>{shownMetrics.validationFailures}</dd></div>
              <div><dt>修复成功</dt><dd>{shownMetrics.repairs}</dd></div>
              <div><dt>写超时</dt><dd>{shownMetrics.timeouts}</dd></div>
              <div><dt>幂等折叠</dt><dd>{shownMetrics.idempotentHits}</dd></div>
              <div><dt>最终问题</dt><dd>{shownMetrics.finalIssues.length}</dd></div>
            </dl>
            {draft.text && draft.text !== reply && (
              <article className="slip rejected">
                <header>修订前 · 不能发出</header>
                <p><Marked text={draft.text} spans={draft.spans} /></p>
              </article>
            )}
            <article className="slip final">
              <header>{streaming ? "正在写出最终回复" : "最终回复"}</header>
              {detail.run?.prompt && (
                <p className="dim prompt-ref">
                  本次运行绑定：prompt「{detail.run.prompt.name} v{detail.run.prompt.version}」 · {detail.run.prompt.env === "pre" ? "预发端点" : "线上端点"} · {detail.run.model}
                </p>
              )}
              <p>{reply || (streaming ? "等待模型收束…" : "还没有回复")}</p>
            </article>
          </>
        )}
      </section>

      <aside className="trace">
        <div className="trace-head">
          <p className="eyebrow">轨迹</p>
          <strong>{streaming ? "实时" : "最近一次"}</strong>
        </div>
        <ol>
          {events.map((event) => (
            <li key={`${event.seq}-${event.type}`} className={event.level}>
              <div>
                <b>{event.title}</b>
                {event.detail && <p>{event.detail}</p>}
                <Raw event={event} />
              </div>
            </li>
          ))}
          {!events.length && <li className="info"><div><b>还没有轨迹</b><p>播放一次，失败和修复会按真实顺序出现。</p></div></li>}
        </ol>
      </aside>

      {settingsOpen && (
        <div className="drawer-backdrop" onClick={() => setSettingsOpen(false)}>
          <form
            className="drawer"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              persistSettings().catch((reason: Error) => setError(reason.message));
            }}
          >
            <p className="eyebrow">只留在这个进程的内存里</p>
            <h2>接入 OpenAI 兼容接口</h2>
            <label>
              Base URL
              <input value={draftKey.baseUrl} onChange={(event) => setDraftKey({ ...draftKey, baseUrl: event.target.value })} />
            </label>
            <label>
              模型
              <input value={draftKey.model} onChange={(event) => setDraftKey({ ...draftKey, model: event.target.value })} />
            </label>
            <label>
              API Key
              <input
                type="password"
                value={draftKey.apiKey}
                placeholder={settings?.hasKey ? "已保存，留空则保持原密钥" : "不会写入仓库"}
                onChange={(event) => setDraftKey({ ...draftKey, apiKey: event.target.value })}
              />
            </label>
            <h3 className="drawer-sub">预发端点（发版前跑同一批用例当门禁）</h3>
            <label>
              预发 Base URL
              <input
                value={draftKey.preBaseUrl}
                placeholder="https://pre.your-gateway.com/v1"
                onChange={(event) => setDraftKey({ ...draftKey, preBaseUrl: event.target.value })}
              />
            </label>
            <label>
              预发模型
              <input
                value={draftKey.preModel}
                placeholder={settings?.model ? `留空沿用 ${settings.model}` : "预发环境的模型名"}
                onChange={(event) => setDraftKey({ ...draftKey, preModel: event.target.value })}
              />
            </label>
            <label>
              预发 API Key
              <input
                type="password"
                value={draftKey.preApiKey}
                placeholder={settings?.hasPreKey ? "已保存，留空则保持原密钥" : "不会写入仓库"}
                onChange={(event) => setDraftKey({ ...draftKey, preApiKey: event.target.value })}
              />
            </label>
            <div className="drawer-actions">
              <button type="button" className="text-button" onClick={() => setSettingsOpen(false)}>取消</button>
              <button className="primary" type="submit">保存</button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}

function summarize(events: TraceEvent[]) {
  return {
    validationFailures: events.filter((event) => event.type === "validation" && event.level === "bad").length,
    repairs: events.filter((event) => event.type === "validation" && event.level === "ok" && /通过/.test(event.title) && /第/.test(event.title)).length,
    timeouts: events.filter((event) => event.type === "timeout").length,
    idempotentHits: events.filter((event) => event.type === "idempotent").length,
    finalIssues: (events.find((event) => event.type === "reply")?.payload as { issues?: unknown[] } | undefined)?.issues ?? [],
  };
}

function Raw({ event }: { event: TraceEvent }) {
  const payload = event.payload as { raw?: string; data?: unknown } | undefined;
  if (!payload?.raw) return null;
  return (
    <pre>{payload.raw}</pre>
  );
}
