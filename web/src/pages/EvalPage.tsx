import { useEffect, useState } from "react";
import type { EvalBatch, EvalResult, Scores } from "../../../src/shared/types";
import { getEvals, runEvals, saveVote, type TicketCard } from "../api";
import { Marked } from "../mark";

export function EvalPage() {
  const [cases, setCases] = useState<TicketCard[]>([]);
  const [batch, setBatch] = useState<EvalBatch | null>(null);
  const [selected, setSelected] = useState("K-1842");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">{batch ? `${batch.id} · ${batch.createdAt.slice(0, 16).replace("T", " ")}` : "还没有批次"}</p>
          <h1>同一工单，两套模型行为</h1>
        </div>
        <button className="primary" onClick={rerun} disabled={busy}>{busy ? "跑测中" : "再跑一轮"}</button>
      </header>
      {error && <p className="banner">{error}</p>}
      <div className="eval-grid">
        <div className="case-table">
          {cases.map((item) => {
            const strict = batch?.results.find((result) => result.caseId === item.id && result.profile === "strict");
            const loose = batch?.results.find((result) => result.caseId === item.id && result.profile === "loose");
            return (
              <button key={item.id} className={item.id === selected ? "case-row active" : "case-row"} onClick={() => setSelected(item.id)}>
                <span>{item.id}</span>
                <strong>{item.title}</strong>
                <em>{strict ? scoreLine(strict.scores) : "—"}</em>
                <em className="dim">{loose ? scoreLine(loose.scores) : "—"}</em>
              </button>
            );
          })}
        </div>
        {current && (
          <section className="compare">
            <p className="stake">{current.stake}</p>
            <div className="pair">
              <ResultCard title="严格演示" result={left} />
              <ResultCard title="松散对照" result={right} />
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

function scoreLine(scores: Scores) {
  return `主需 ${scores.primary} · 事实 ${scores.factuality} · 指令 ${scores.instruction}`;
}

function ResultCard({ title, result }: { title: string; result?: EvalResult }) {
  if (!result) return <article className="result"><header>{title}</header><p>这一轮还没有结果。</p></article>;
  const spans = result.metrics.finalIssues.map((issue) => issue.span);
  return (
    <article className="result">
      <header>
        <span>{title}</span>
        <small>{result.model}</small>
      </header>
      <p className="scoreline">{scoreLine(result.scores)}</p>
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
