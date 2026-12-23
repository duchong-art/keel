import { useEffect, useState } from "react";
import type { CaseHit, EvalBatch, EvalResult, Scores } from "../../../src/shared/types";
import { getEvals, runEvals, saveVote, searchCases, type TicketCard } from "../api";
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

  useEffect(() => {
    getEvals()
      .then((data) => {
        setCases(data.cases);
        setBatch(data.batch);
      })
      .catch((reason: Error) => setError(reason.message));
  }, []);

  const current = cases.find((item) => item.id === selected);
  const left = batch?.results.find((item) => item.caseId === selected && item.profile === "strict");
  const right = batch?.results.find((item) => item.caseId === selected && item.profile === "loose");
  const vote = batch?.votes.find((item) => item.caseId === selected);
  const dims = batch?.rubric?.dimensions ?? fallbackDims;

  useEffect(() => {
    setNote(vote?.note ?? "");
  }, [vote?.note, selected]);

  async function rerun() {
    setBusy(true);
    setError("");
    try {
      setBatch(await runEvals());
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
          </p>
          <h1>同一工单，两套模型行为</h1>
        </div>
        <button className="primary" onClick={rerun} disabled={busy}>{busy ? "跑测中" : "再跑一轮"}</button>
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
                <em>{strict ? scoreLine(strict.scores, dims) : "—"}</em>
                <em className="dim">{loose ? scoreLine(loose.scores, dims) : "—"}</em>
              </button>
            );
          })}
          </div>
        </div>
        {current && (
          <section className="compare">
            <p className="stake">{current.stake}</p>
            <div className="pair">
              <ResultCard title="严格演示" result={left} dims={dims} />
              <ResultCard title="松散对照" result={right} dims={dims} />
            </div>
            <div className="gsb">
              <p>哪边更能交给用户？</p>
              <div>
                <button className={vote?.vote === "left" ? "on" : ""} onClick={() => voteFor("left")}>左边更好</button>
                <button className={vote?.vote === "same" ? "on" : ""} onClick={() => voteFor("same")}>差不多</button>
                <button className={vote?.vote === "right" ? "on" : ""} onClick={() => voteFor("right")}>右边更好</button>
              </div>
              <textarea
                value={note}
                placeholder="记下分歧：幻觉、工具没修好，还是禁词没删。"
                onChange={(event) => setNote(event.target.value)}
                onBlur={() => vote && voteFor(vote.vote)}
              />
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

const fallbackDims = [
  { key: "primary", label: "主需" },
  { key: "factuality", label: "事实性" },
  { key: "instruction", label: "指令" },
];

function ResultCard({ title, result, dims }: { title: string; result?: EvalResult; dims: { key: string; label: string }[] }) {
  if (!result) return <article className="result"><header>{title}</header><p>这一轮还没有结果。</p></article>;
  const spans = result.metrics.finalIssues.map((issue) => issue.span);
  return (
    <article className="result">
      <header>
        <span>{title}</span>
        <small>{result.model}</small>
      </header>
      <p className="scoreline">{scoreLine(result.scores, dims)}</p>
      <div className="tags">
        {result.tags.map((tag) => (
          <span key={tag} className={tag === "通过" ? "tag ok" : "tag"}>{tag}</span>
        ))}
      </div>
      <p className="reply"><Marked text={result.reply || "没有形成回复"} spans={spans} /></p>
      {result.draft !== result.reply && <p className="draft-note">草稿：{result.draft}</p>}
    </article>
  );
}
