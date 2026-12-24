import { useEffect, useMemo, useState } from "react";
import type { AttributionItem, AttributionReport, Rubric } from "../../../src/shared/types";
import { exportCsvUrl, getAttribution, getRubrics } from "../api";
import { localStamp } from "../labels";
import { runSourceOf, useSuiteLedger } from "../suite";

/** 一屏要能读出：哪层最烂、哪类最多、这类拖了多少分、点进去是谁。 */
export function AttribPage() {
  const { key, spec } = useSuiteLedger();
  const [report, setReport] = useState<AttributionReport | null>(null);
  const [rubrics, setRubrics] = useState<Rubric[]>([]);
  const [scoring, setScoring] = useState("");
  const [pick, setPick] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const own = key === "keel";
  const scoringKey = `keel-attrib-rubric-${key}`;

  async function load(rubricId: string) {
    setBusy(true);
    setError("");
    try {
      setReport(await getAttribution(key, rubricId || undefined));
    } catch (reason) {
      setReport(null);
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const saved = localStorage.getItem(scoringKey) ?? "";
    setScoring(saved);
    setReport(null);
    setPick("");
    setFilter("");
    getRubrics(key)
      .then((data) => setRubrics(data.rubrics))
      .catch(() => setRubrics([]));
    void load(saved);
  }, [key, scoringKey]);

  function chooseScoring(id: string) {
    setScoring(id);
    localStorage.setItem(scoringKey, id);
    void load(id);
  }

  const items = report?.items ?? [];
  const max = Math.max(1, ...items.map((item) => item.count));
  const active = items.find((item) => item.key === pick) ?? items[0] ?? null;
  // 只要显式选了版本就给反馈：命中条数本来就不会动，得说清分数到底变没变
  const rescoring = report?.scoreSource === "recomputed";

  const drill = useMemo(() => {
    const rows = active?.rows ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => `${row.title}${row.caseId}${row.snippet}`.toLowerCase().includes(q));
  }, [active, filter]);

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">
            {report
              ? `${report.batchId} · ${localStamp(report.createdAt)} · ${report.total} 条记账${
                  report.rubric
                    ? report.scoreSource === "recomputed"
                      ? ` · 按 ${report.rubric.name} v${report.rubric.version} 重算`
                      : ` · rubric ${report.rubric.name} v${report.rubric.version}`
                    : ""
                }`
              : "还没有批次"}
            {report && ` · 生效均分 ${report.average.toFixed(2)}/2`}
            {" · 当前场景 "}
            {spec?.label ?? key}
          </p>
          <h1>Badcase 归因看板</h1>
        </div>
        <div className="head-actions">
          {rubrics.length > 0 && (
            <label className="rubric-pick">
              <span>打分口径</span>
              <select value={scoring} onChange={(event) => chooseScoring(event.target.value)} disabled={busy}>
                <option value="">落库分（跑批当时）</option>
                {rubrics.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} v{item.version}
                    {report?.batchRubric?.version === item.version ? " · 落库口径" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {items.length > 0 && (
            <label className="rubric-pick">
              <span>聚焦类别</span>
              <select value={active?.key ?? ""} onChange={(event) => setPick(event.target.value)}>
                {items.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.layer} · {item.label}（{item.count}）
                  </option>
                ))}
              </select>
            </label>
          )}
          {report && (
            <a className="ghost-button" href={exportCsvUrl(key)}>
              导出 CSV
            </a>
          )}
          {report && (
            <button className="text-button" onClick={() => load(scoring)} disabled={busy}>
              {busy ? "归因中" : "重新归因"}
            </button>
          )}
        </div>
      </header>
      {error && <p className="banner">{error}</p>}
      {!own && !error && (
        <p className="hint">
          这批指标来自 {spec?.label ?? key}（跑测在{runSourceOf(spec)}）：归因只读已落库的 metrics / issues / reply，不改打分口径，那一侧重跑一次就能对齐。
        </p>
      )}
      {rescoring && (
        <p className="hint">
          {report.scoreChanges
            ? `按 ${report.rubric?.name} v${report.rubric?.version} 重算：${report.scoreChanges}/${report.total} 条机器分变了。命中条数不动——归因只看轨迹指标；动的是层次卡的命中均分、类别落差和下钻排序。人工覆盖过的条目保留原判定，不参与重算。`
            : `按 ${report.rubric?.name} v${report.rubric?.version} 重算后 ${report.total} 条机器分与落库完全一致，所以看板不动：这版规则对本批没有判定差异。`}
        </p>
      )}
      {busy && <p className="hint">归因中……</p>}
      {report && (
        <div className="eval-grid">
          <div className="case-col">
            <div className="attrib-layers">
              {report.layers.map((layer) => (
                <div key={layer.layer} className="attrib-layer">
                  <b>{layer.layer}</b>
                  <span>{layer.fail} 条失效</span>
                  <em className="dim">{layer.guard} 条护栏生效</em>
                  <AvgTag value={layer.avgScore} average={report.average} label="命中均分" />
                </div>
              ))}
              <div className="attrib-layer clean">
                <b>零归因</b>
                <span>{report.clean} 条</span>
                <em className="dim">占比 {report.total ? Math.round((report.clean / report.total) * 100) : 0}%</em>
                <AvgTag value={report.cleanScore} average={report.average} label="均分" />
              </div>
            </div>
            <div className="attrib-bars">
              {items.length === 0 && (
                <p className="hit-empty">这批没有任何归因命中——先确认词表是否覆盖了这个场景的指标，别把"没规则"读成"没问题"。</p>
              )}
              {items.map((item) => (
                <button
                  key={item.key}
                  className={item.key === active?.key ? `attrib-item ${item.tone} on` : `attrib-item ${item.tone}`}
                  onClick={() => setPick(item.key)}
                >
                  <span className="attrib-name">
                    {item.label}
                    <em className="dim">{item.layer}</em>
                  </span>
                  <span className="attrib-bar">
                    <i style={{ width: `${Math.max(4, (item.count / max) * 100)}%` }} />
                  </span>
                  <span className="attrib-num">
                    {item.count}
                    <em className="dim">{Math.round(item.share * 100)}%</em>
                  </span>
                </button>
              ))}
            </div>
            <p className="hint">
              条形长度是命中条数占本批的比例，这部分与打分口径无关；卡片里的命中均分会跟着口径动。护栏类（绿色）不是失败：它说明机制挡住了问题，只用来判断这套护栏值不值得留成本。
            </p>
          </div>
          {active ? (
            <AttribDetail item={active} average={report.average} drill={drill} filter={filter} onFilter={setFilter} total={report.total} profiles={report.profiles} />
          ) : (
            <section className="compare">
              <p className="hit-empty">{own ? "先跑一轮评测（运行页或评测页），这里就有分布。" : `等${runSourceOf(spec)}提交一批指标，这里就有分布。`}</p>
            </section>
          )}
        </div>
      )}
    </main>
  );
}

/** 层卡上的分数读数：相对全批均分染个色，换口径时这里动、条数不动。 */
function AvgTag({ value, average, label }: { value: number | null; average: number; label: string }) {
  if (value === null) {
    return (
      <em className="attrib-avg na">
        {label} —
      </em>
    );
  }
  const tone = value <= average - 0.15 ? "bad" : value >= average + 0.15 ? "good" : "warn";
  return (
    <em className={`attrib-avg ${tone}`}>
      {label} {value.toFixed(2)}
    </em>
  );
}

function AttribDetail({
  item,
  average,
  drill,
  filter,
  onFilter,
  total,
  profiles,
}: {
  item: AttributionItem;
  average: number;
  drill: AttributionReport["items"][number]["rows"];
  filter: string;
  onFilter: (value: string) => void;
  total: number;
  profiles: string[];
}) {
  const lift = item.lift;
  return (
    <section className="compare">
      <div className="kappa-head">
        <div className="kappa-number">
          <b>{item.count}</b>
          <span>{item.label} · {item.layer}</span>
        </div>
        <span className={item.tone === "fail" ? "chip bad" : "chip good"}>{item.tone === "fail" ? "真失效" : "护栏生效"}</span>
        {lift !== null && (
          <span className={lift < -0.15 ? "chip bad" : lift > 0.15 ? "chip good" : "chip warn"}>
            命中均分 {item.avgScore?.toFixed(2)} · 相对全批 {lift > 0 ? "+" : ""}
            {lift.toFixed(2)}
          </span>
        )}
        <p className="stake">
          占本批 {Math.round(item.share * 100)}%（{item.count}/{total}）
          {item.threshold !== undefined ? ` · 阈值 >${item.threshold}` : ""} · 全批均分 {average.toFixed(2)}/2
        </p>
      </div>
      <div className="tags">
        {profiles.map((profile) => (
          <span key={profile} className="tag">
            {profile} {item.byProfile[profile] ?? 0}
          </span>
        ))}
      </div>
      <div className="dimension">
        <h3>该派谁修</h3>
        <p className="stake">{item.action}</p>
      </div>
      <div className="dimension">
        <h3>
          下钻明细
          <code>按生效分升序，最多 12 条</code>
        </h3>
        <div className="case-search">
          <input value={filter} placeholder="在本类内检索：工单名 / 回复片段" onChange={(event) => onFilter(event.target.value)} />
        </div>
        {drill.length === 0 && <p className="hit-empty">没有命中这条检索，换个说法。</p>}
        {drill.map((row) => (
          <div key={`${row.caseId}-${row.profile}`} className="attrib-row">
            <div className="attrib-row-head">
              <b>{row.title}</b>
              <em className="dim">{row.profile}</em>
              <code>
                {row.score.toFixed(1)}
                {row.overridden ? " 人工" : ""}
              </code>
              <span>{row.reasons.join(" · ")}</span>
            </div>
            <p className="dim">{row.snippet}</p>
          </div>
        ))}
      </div>
      <p className="hint">
        归因不落库：每次从这批已存的 metrics 现算，所以改完词表或补了规则，历史批次立刻按新口径重排。要固化结论就导 CSV 或标金标。
      </p>
    </section>
  );
}
