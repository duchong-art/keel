import { useEffect, useState } from "react";
import type { CaseHit, EvalBatch, EvalResult, Rubric, Scores } from "../../../src/shared/types";
import { exportCsvUrl, getEvals, getRubrics, runEvals, saveGold, saveOverride, saveVote, searchCases, type TicketCard } from "../api";
import { Marked } from "../mark";

export function EvalPage() {
  const [cases, setCases] = useState<TicketCard[]>([]);
  const [batch, setBatch] = useState<EvalBatch | null>(null);
  const [selected, setSelected] = useState("K-1842");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<CaseHit[] | null>(null);
  const [choice, setChoice] = useState<"left" | "same" | "right" | null>(null);
  const [rubrics, setRubrics] = useState<Rubric[]>([]);
  const [rubricId, setRubricId] = useState("");

  useEffect(() => {
    Promise.all([
      getEvals().catch((reason: Error) => {
        setError(reason.message);
        return null;
      }),
      getRubrics().catch(() => null),
    ]).then(([evalData, rubData]) => {
      if (evalData) {
        setCases(evalData.cases);
        setBatch(evalData.batch);
      }
      if (rubData) {
        const list = rubData.rubrics;
        setRubrics(list);
        const saved = list.find((item) => item.id === localStorage.getItem("keel-eval-rubric"))?.id;
        const batchRubric = list.find((item) => item.id === evalData?.batch?.rubric?.id)?.id;
        setRubricId(saved ?? batchRubric ?? list[0]?.id ?? "");
      }
    });
  }, []);

  const current = cases.find((item) => item.id === selected);
  const left = batch?.results.find((item) => item.caseId === selected && item.profile === "strict");
  const right = batch?.results.find((item) => item.caseId === selected && item.profile === "loose");
  const vote = batch?.votes.find((item) => item.caseId === selected);
  const dims = batch?.rubric?.dimensions ?? fallbackDims;

  useEffect(() => {
    setNote(vote?.note ?? "");
    setChoice(null);
  }, [vote?.note, selected]);

  async function rerun() {
    setBusy(true);
    setError("");
    try {
      setBatch(await runEvals(rubricId || undefined));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function voteFor(choice: "left" | "same" | "right") {
    if (!batch) return;
    setBatch(await saveVote({ batchId: batch.id, caseId: selected, vote: choice, note }));
  }

  async function override(input: { caseId: string; profile: string; scores?: Record<string, number>; reason?: string; clear?: boolean }) {
    setBusy(true);
    setError("");
    try {
      setBatch(await saveOverride(input));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function markGold(input: { caseId: string; profile: "strict" | "loose" | "live"; scores: Scores; note: string }): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await saveGold(input);
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function lookup() {
    const q = query.trim();
    if (!q) {
      setHits(null);
      return;
    }
    try {
      setHits(await searchCases(q));
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">
            {batch ? `${batch.id} · ${batch.createdAt.slice(0, 16).replace("T", " ")}` : "还没有批次"}
            {batch?.rubric ? ` · rubric ${batch.rubric.name} v${batch.rubric.version}` : ""}
            {batch?.stats ? ` · ${batch.stats.total} 任务 · 并发 ${batch.stats.concurrency} · 令牌桶 ${batch.stats.capacity}/${batch.stats.refillPerSec}/s · 用时 ${(batch.stats.durationMs / 1000).toFixed(1)}s` : ""}
          </p>
          <h1>同一工单，两套模型行为</h1>
        </div>
        <div className="head-actions">
          {rubrics.length > 0 && (
            <label className="rubric-pick">
              <span>按此规则跑</span>
              <select
                value={rubricId}
                onChange={(event) => {
                  setRubricId(event.target.value);
                  localStorage.setItem("keel-eval-rubric", event.target.value);
                }}
                disabled={busy}
              >
                {rubrics.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} v{item.version}
                  </option>
                ))}
              </select>
            </label>
          )}
          {batch && (
            <a className="ghost-button" href={exportCsvUrl()}>
              导出 CSV
            </a>
          )}
          <button className="primary" onClick={rerun} disabled={busy}>{busy ? "跑测中" : "再跑一轮"}</button>
        </div>
      </header>
      {error && <p className="banner">{error}</p>}
      <div className="eval-grid">
        <div className="case-col">
          <div className="case-search">
            <input
              value={query}
              placeholder="检索历史案例：关键词 / 失效标签"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && lookup()}
            />
            <button onClick={lookup}>检索</button>
          </div>
          {hits && (
            <div className="hit-table">
              {hits.length === 0 && <p className="hit-empty">没有命中，换个说法或标签。</p>}
              {hits.map((hit) => (
                <button
                  key={`${hit.batchId}-${hit.caseId}-${hit.profile}`}
                  className={hit.caseId === selected ? "case-row active" : "case-row"}
                  onClick={() => setSelected(hit.caseId)}
                >
                  <span>{hit.caseId}</span>
                  <strong>{hit.title}</strong>
                  <em className="hit-snippet">{hit.snippet}</em>
                  <em className="dim">{hit.tags.join(" · ") || hit.profile}</em>
                </button>
              ))}
            </div>
          )}
          <div className="case-table">
          {cases.map((item) => {
            const strict = batch?.results.find((result) => result.caseId === item.id && result.profile === "strict");
            const loose = batch?.results.find((result) => result.caseId === item.id && result.profile === "loose");
            return (
              <button key={item.id} className={item.id === selected ? "case-row active" : "case-row"} onClick={() => setSelected(item.id)}>
                <span>{item.id}</span>
                <strong>{item.title}</strong>
                <em>{strict ? scoreLine(eff(strict), dims) + (strict.override ? " ·人工" : "") : "—"}</em>
                <em className="dim">{loose ? scoreLine(eff(loose), dims) + (loose.override ? " ·人工" : "") : "—"}</em>
              </button>
            );
          })}
          </div>
        </div>
        {current && (
          <section className="compare">
            <p className="stake">{current.stake}</p>
            <div className="pair">
              <ResultCard title="严格演示" result={left} dims={dims} busy={busy} onOverride={override} onGold={markGold} />
              <ResultCard title="松散对照" result={right} dims={dims} busy={busy} onOverride={override} onGold={markGold} />
            </div>
            <div className="gsb">
              <p>哪边更能交给用户？</p>
              <div>
                <button className={(choice ?? vote?.vote) === "left" ? "on" : ""} onClick={() => setChoice("left")}>左边更好</button>
                <button className={(choice ?? vote?.vote) === "same" ? "on" : ""} onClick={() => setChoice("same")}>差不多</button>
                <button className={(choice ?? vote?.vote) === "right" ? "on" : ""} onClick={() => setChoice("right")}>右边更好</button>
              </div>
              <textarea
                value={note}
                placeholder="记下分歧：幻觉、工具没修好，还是禁词没删。"
                onChange={(event) => setNote(event.target.value)}
              />
              <div className="gsb-actions">
                {vote && !choice && <span className="dim">已记录：{voteLabel(vote.vote)}，可改选后重新提交</span>}
                <button
                  className="primary"
                  disabled={!choice || busy}
                  onClick={() => choice && voteFor(choice)}
                >
                  {busy ? "提交中" : "提交裁决"}
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function scoreLine(scores: Scores, dims: { key: string; label: string }[]) {
  return dims.map((dimension) => `${dimension.label} ${scores[dimension.key] ?? "–"}`).join(" · ");
}

function voteLabel(vote: "left" | "same" | "right") {
  return vote === "left" ? "左边更好" : vote === "right" ? "右边更好" : "差不多";
}

function eff(result: EvalResult): Scores {
  return result.override?.scores ?? result.scores;
}

const fallbackDims = [
  { key: "primary", label: "主需" },
  { key: "factuality", label: "事实性" },
  { key: "instruction", label: "指令" },
];

function ResultCard({
  title,
  result,
  dims,
  busy,
  onOverride,
  onGold,
}: {
  title: string;
  result?: EvalResult;
  dims: { key: string; label: string }[];
  busy: boolean;
  onOverride: (input: { caseId: string; profile: string; scores?: Record<string, number>; reason?: string; clear?: boolean }) => void;
  onGold: (input: { caseId: string; profile: "strict" | "loose" | "live"; scores: Scores; note: string }) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, number>>({});
  const [reason, setReason] = useState("");
  const [goldOpen, setGoldOpen] = useState(false);
  const [goldNote, setGoldNote] = useState("");
  const [goldDone, setGoldDone] = useState(false);
  if (!result) return <article className="result"><header>{title}</header><p>这一轮还没有结果。</p></article>;
  const spans = result.metrics.finalIssues.map((issue) => issue.span);
  const override = result.override;
  function startEdit() {
    setDraft({ ...result!.scores, ...(result!.override?.scores ?? {}) });
    setReason(result!.override?.reason ?? "");
    setOpen(true);
  }
  return (
    <article className="result">
      <header>
        <span>{title}</span>
        <small>{result.model}</small>
      </header>
      <p className="scoreline">
        {scoreLine(eff(result), dims)}
        {override && <span className="chip warn">人工复核</span>}
      </p>
      {override && <p className="override-reason">机器分 {scoreLine(result.scores, dims)} · 理由：{override.reason}</p>}
      <div className="tags">
        {result.tags.map((tag) => (
          <span key={tag} className={tag === "通过" ? "tag ok" : "tag"}>{tag}</span>
        ))}
      </div>
      <p className="reply"><Marked text={result.reply || "没有形成回复"} spans={spans} /></p>
      {result.draft !== result.reply && <p className="draft-note">草稿：{result.draft}</p>}
      {open ? (
        <div className="override-box">
          <div className="override-dims">
            {dims.map((dimension) => (
              <label key={dimension.key} className="override-dim">
                <span>{dimension.label}</span>
                <select
                  value={draft[dimension.key] ?? 0}
                  onChange={(event) => setDraft({ ...draft, [dimension.key]: Number(event.target.value) })}
                >
                  <option value={0}>0</option>
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                </select>
              </label>
            ))}
          </div>
          <textarea
            value={reason}
            placeholder="改分理由（必填）：规则哪里判错了，证据是什么。"
            onChange={(event) => setReason(event.target.value)}
          />
          <div className="override-actions">
            <button className="text-button" onClick={() => setOpen(false)}>取消</button>
            {override && (
              <button
                className="text-button danger"
                disabled={busy}
                onClick={() => {
                  onOverride({ caseId: result!.caseId, profile: result!.profile, clear: true });
                  setOpen(false);
                }}
              >
                撤销覆盖
              </button>
            )}
            <button
              className="primary"
              disabled={busy || reason.trim().length < 2}
              onClick={() => {
                onOverride({ caseId: result!.caseId, profile: result!.profile, scores: draft, reason: reason.trim() });
                setOpen(false);
              }}
            >
              保存人工分
            </button>
          </div>
        </div>
      ) : (
        <div className="override-actions">
          <button className="text-button" onClick={startEdit}>{override ? "修改人工分" : "复核改分"}</button>
        </div>
      )}
      <div className="gold-row">
        {goldDone ? (
          <span className="chip good">已设为金标</span>
        ) : (
          <button
            className="text-button"
            onClick={() => {
              setGoldNote(override?.reason ?? "");
              setGoldOpen(!goldOpen);
            }}
          >
            设为金标
          </button>
        )}
        {goldOpen && !goldDone && (
          <div className="override-box">
            <textarea
              value={goldNote}
              placeholder="金标依据（必填）：为什么这套档位是对的，人工裁决也要可审计。"
              onChange={(event) => setGoldNote(event.target.value)}
            />
            <p className="dim gold-hint">取当前生效分：{scoreLine(eff(result), dims)}</p>
            <div className="override-actions">
              <button className="text-button" onClick={() => setGoldOpen(false)}>取消</button>
              <button
                className="primary"
                disabled={busy || goldNote.trim().length < 2}
                onClick={async () => {
                  const ok = await onGold({ caseId: result!.caseId, profile: result!.profile, scores: eff(result!), note: goldNote.trim() });
                  if (ok) {
                    setGoldOpen(false);
                    setGoldDone(true);
                  }
                }}
              >
                确认金标
              </button>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
