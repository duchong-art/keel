import { useEffect, useMemo, useState } from "react";
import type { Rubric, RubricPredicate, RescoreReport } from "../../../src/shared/types";
import { createRubric, getRubrics, rescore } from "../api";
import { issueLabels, localStamp, metricLabels } from "../labels";
import { useSuiteLedger } from "../suite";

const opText = { eq: "=", lte: "≤", gte: "≥" } as const;

function predText(pred: RubricPredicate): string {
  switch (pred.type) {
    case "always":
      return "兜底";
    case "replyNonEmpty":
      return "有回复";
    case "noMissingRequiredTools":
      return "必需工具全部调成";
    case "metric":
      return `${metricLabels[pred.metric] ?? pred.metric} ${opText[pred.op]} ${pred.value}`;
    case "issueCount": {
      const base = issueLabels[pred.issueType] ?? pred.issueType;
      return `${base}${pred.severity ? `(${pred.severity})` : ""} ${opText[pred.op]} ${pred.value}`;
    }
    case "all":
      return pred.of.map(predText).join(" 且 ");
  }
}

export function RubricPage() {
  const { key, spec } = useSuiteLedger();
  const [rubrics, setRubrics] = useState<Rubric[]>([]);
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<RescoreReport | null>(null);

  const pickKey = `keel-rubric-selected-${key}`;
  const reportKey = `keel-rubric-report-${key}`;

  useEffect(() => {
    setReport(null);
    setRubrics([]);
    setSelected("");
    setEditing(false);
    getRubrics(key)
      .then((data) => {
        setRubrics(data.rubrics);
        const saved = data.rubrics.find((item) => item.id === sessionStorage.getItem(pickKey))?.id;
        setSelected((current) => current || saved || data.rubrics[0]?.id || "");
        const cached = sessionStorage.getItem(reportKey);
        if (cached) {
          try {
            setReport(JSON.parse(cached) as RescoreReport);
          } catch {
            sessionStorage.removeItem(reportKey);
          }
        }
      })
      .catch((reason: Error) => setError(reason.message));
  }, [key, pickKey, reportKey]);

  const current = useMemo(() => rubrics.find((item) => item.id === selected) ?? rubrics[0], [rubrics, selected]);

  function startEdit() {
    if (!current) return;
    setError("");
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const base = current.name.replace(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "");
    setText(JSON.stringify({ name: `${base} ${stamp}`, severity: current.severity, dimensions: current.dimensions }, null, 2));
    setEditing(true);
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const data = await createRubric({ ...parsed, suite: key });
      setRubrics(data.rubrics);
      const newest = data.rubrics[0]?.id ?? "";
      setSelected(newest);
      sessionStorage.setItem(pickKey, newest);
      setEditing(false);
      if (report && newest) void doRescore(newest);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function doRescore(rubricId: string) {
    setBusy(true);
    setError("");
    try {
      const next = await rescore({ rubricId, suite: key });
      setReport(next);
      sessionStorage.setItem(reportKey, JSON.stringify(next));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function pickVersion(id: string) {
    setSelected(id);
    sessionStorage.setItem(pickKey, id);
    if (report) void doRescore(id);
  }

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">规则即配置 · 历史批次可用任意版本重算 · 当前场景 {spec?.label ?? key}</p>
          <h1>Rubric 版本</h1>
        </div>
        <button className="primary" onClick={startEdit} disabled={!current}>
          另存为新版本
        </button>
      </header>
      {error && <p className="banner">{error}</p>}
      {editing && (
        <section className="import-panel">
          <p className="hint">
            改 name / severity / dimensions 后保存即为新版本，落在当前场景 {spec?.label ?? key} 自己的版本序列里。
            每个维度的最后一档 when 必须是 always 兜底；score 只能是 0/1/2 且维度内不重复。
            {spec && <> 谓词只能用本场景词表：指标 {spec.metrics.join(" / ")}，失效 {spec.issueTypes.join(" / ")}——越界整条拒收。</>}
          </p>
          <textarea value={text} onChange={(event) => setText(event.target.value)} />
          <div className="import-actions">
            <button className="text-button" onClick={() => setEditing(false)}>
              取消
            </button>
            <button className="primary" onClick={submit} disabled={busy || !text.trim()}>
              {busy ? "保存中" : "保存为新版本"}
            </button>
          </div>
        </section>
      )}
      <div className="eval-grid">
        <div className="case-col">
          <div className="case-table">
            {rubrics.map((item, index) => (
              <button
                key={item.id}
                className={item.id === current?.id ? "case-row active" : "case-row"}
                onClick={() => pickVersion(item.id)}
              >
                <span>v{item.version}</span>
                <strong>{item.name}</strong>
                <em>{item.dimensions.map((dimension) => dimension.label).join(" / ")}</em>
                <em className="dim">
                  {localStamp(item.createdAt)}
                  {index === 0 ? " · 跑测生效中" : ""}
                </em>
              </button>
            ))}
          </div>
        </div>
        {current && (
          <section className="compare">
            <p className="stake">
              严重度映射：
              {Object.entries(current.severity)
                .map(([type, level]) => `${issueLabels[type] ?? type} → ${level}`)
                .join("，")}
            </p>
            {current.dimensions.map((dimension) => (
              <div key={dimension.key} className="dimension">
                <h3>
                  {dimension.label} <code>{dimension.key}</code>
                </h3>
                {dimension.levels.map((level, index) => (
                  <div key={index} className="level-row">
                    <b className={level.score >= 2 ? "chip good" : level.score === 1 ? "chip warn" : "chip bad"}>{level.score}</b>
                    <span>{predText(level.when)}</span>
                    <em>{level.note}</em>
                  </div>
                ))}
              </div>
            ))}
            <div className="rescore">
              <h3>重算该场景最新批次（按当前选中版本，不动原数据纯对比）</h3>
              <div className="rescore-controls">
                <button className="primary" onClick={() => current && doRescore(current.id)} disabled={busy || !current}>
                  {busy ? "重算中" : `用 v${current?.version ?? ""} 重算`}
                </button>
              </div>
              {report && (
                <>
                  <p className="import-result">
                    <b>
                      {report.summary.changed}/{report.summary.total} 条结果变化 · 升 {report.summary.improved} · 降 {report.summary.degraded}
                    </b>
                  </p>
                  <div className="rescore-table">
                    {report.rows.map((row, index) => (
                      <div key={index} className={row.changed ? "rescore-row diff" : row.overridden ? "rescore-row held" : "rescore-row"}>
                        <span>{row.caseId}</span>
                        <em className="dim">{row.profile}</em>
                        <code>{JSON.stringify(row.oldScores)}</code>
                        <span>{row.overridden ? "保留" : "→"}</span>
                        <code>{JSON.stringify(row.newScores)}</code>
                        {row.overridden && <b className="chip warn" title={row.overrideReason}>人工覆盖</b>}
                        {!row.overridden && row.delta !== 0 && <b className={row.delta > 0 ? "chip good" : "chip bad"}>{row.delta > 0 ? `+${row.delta}` : row.delta}</b>}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
