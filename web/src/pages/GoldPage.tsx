import { useEffect, useState } from "react";
import type { CalibrationReport, GoldLabel } from "../../../src/shared/types";
import { deleteGold, getGold, getRubrics, runCalibration } from "../api";
import { localStamp } from "../labels";
import { runSourceOf, useSuiteLedger } from "../suite";

function kappaBadge(kappa: number) {
  if (kappa >= 0.8) return { text: "几乎完全一致", cls: "chip good" };
  if (kappa >= 0.6) return { text: "高度一致", cls: "chip good" };
  if (kappa >= 0.4) return { text: "中等一致", cls: "chip warn" };
  return { text: "一致性不足", cls: "chip bad" };
}

const scoreText = (scores: Record<string, number>, labels: Record<string, string>) =>
  Object.entries(scores).map(([key, value]) => `${labels[key] ?? key} ${value}`).join(" · ");

export function GoldPage() {
  const { key, spec } = useSuiteLedger();
  const [gold, setGold] = useState<GoldLabel[]>([]);
  const [dimLabels, setDimLabels] = useState<Record<string, string>>({});
  const [report, setReport] = useState<CalibrationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setReport(null);
    setGold([]);
    // 维度中文名跟着场景的生效规则走，金标行里不再露 primary / factuality 这种键名
    getRubrics(key)
      .then((data) => setDimLabels(Object.fromEntries((data.rubrics[0]?.dimensions ?? []).map((d) => [d.key, d.label]))))
      .catch(() => setDimLabels({}));
    getGold(key)
      .then((data) => {
        setGold(data.gold);
        if (data.gold.length > 0) {
          runCalibration(key)
            .then(setReport)
            .catch(() => {});
        }
      })
      .catch((reason: Error) => setError(reason.message));
  }, [key]);

  async function calibrate() {
    setBusy(true);
    setError("");
    try {
      setReport(await runCalibration(key));
    } catch (reason) {
      setError((reason as Error).message);
      setReport(null);
    } finally {
      setBusy(false);
    }
  }

  async function remove(item: GoldLabel) {
    setError("");
    try {
      setGold((await deleteGold(item.caseId, item.profile, key)).gold);
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  const badge = report ? kappaBadge(report.kappa) : null;
  const caseNames = Object.fromEntries(gold.map((item) => [item.caseId, item.title ?? item.caseId]));

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">
            金标即锚点 · 机器分与人工金标算 Cohen&apos;s Kappa · 当前场景 {spec?.label ?? key}
          </p>
          <h1>金标集与一致性校准</h1>
        </div>
        <button className="primary" onClick={calibrate} disabled={busy || gold.length === 0}>
          {busy ? "校准中" : "对最新批次执行校准"}
        </button>
      </header>
      {error && <p className="banner">{error}</p>}
      {key !== "keel" && (
        <p className="hint">
          金标由跑测那一侧（{runSourceOf(spec)}）标注，这里看到同一份账本；profile 词表 {spec?.profiles.join(" / ")}，与 keel 自己的用例互不覆盖。
        </p>
      )}
      <div className="eval-grid">
        <div className="case-col">
          <div className="case-table">
            {gold.length === 0 && (
              <p className="hit-empty">
                {key === "keel"
                  ? "还没有金标。到评测页的结果卡上点「设为金标」，把确认过的正确档位固化下来。"
                  : `这个场景还没有金标。到${runSourceOf(spec)}标注，内核这边立刻可见。`}
              </p>
            )}
            {gold.map((item) => (
              <div key={`${item.caseId}-${item.profile}`} className="case-row admin">
                <span>{item.caseId}</span>
                <div className="admin-main">
                  <strong>{item.profile}{item.title && item.title !== item.caseId ? ` · ${item.title}` : ""}</strong>
                  <em>{scoreText(item.scores, dimLabels)}</em>
                  <em className="dim">{item.note}</em>
                  <em className="dim">{localStamp(item.updatedAt)}</em>
                </div>
                <div className="case-actions">
                  <button className="text-button danger" onClick={() => remove(item)}>
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
        {report && (
          <section className="compare">
            <div className="kappa-head">
              <div className="kappa-number">
                <b>{report.kappa.toFixed(3)}</b>
                <span>Cohen&apos;s Kappa（全部维度合并）</span>
              </div>
              {badge && <span className={badge.cls}>{badge.text}</span>}
              <p className="stake">
                对齐 {report.pairs} 条金标结果 · 一致率 {(report.agreement * 100).toFixed(1)}%
                {report.rubric ? ` · 批次按 ${report.rubric.name} v${report.rubric.version} 打分` : ""}
              </p>
            </div>
            <div className="dimension">
              <h3>分维度一致性</h3>
              {report.dimensions.map((item) => (
                <div key={item.key} className="level-row">
                  <b className={kappaBadge(item.kappa).cls === "chip good" ? "chip good" : kappaBadge(item.kappa).cls === "chip warn" ? "chip warn" : "chip bad"}>
                    {item.kappa.toFixed(2)}
                  </b>
                  <span>
                    {item.label} <code>{item.key}</code>
                  </span>
                  <em>
                    {item.pairs} 对 · 一致率 {(item.agreement * 100).toFixed(0)}% · {kappaBadge(item.kappa).text}
                  </em>
                </div>
              ))}
            </div>
            <div className="dimension">
              <h3>分歧样本（集中复核队列）</h3>
              {report.disagreements.length === 0 && <p className="hit-empty">机器与金标零分歧——这套 rubric 可以当前置基线用。</p>}
              {report.disagreements.map((row, index) => (
                <div key={index} className="rescore-row diff">
                  <span>{caseNames[row.caseId] ?? row.caseId}</span>
                  <em className="dim">{row.profile}</em>
                  <span>{row.label}</span>
                  <code>机器 {row.machine}</code>
                  <span>vs</span>
                  <code>金标 {row.gold}</code>
                </div>
              ))}
            </div>
            <p className="hint">
              分歧聚集在哪个维度，就说明该维度的档位规则和金标口径没对齐：要么改 rubric 新版本重算，要么修金标说明。Kappa &lt; 0.6 时评测结论不可信，先校准再谈验收。
            </p>
          </section>
        )}
      </div>
    </main>
  );
}
