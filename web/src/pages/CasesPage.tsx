import { useEffect, useState } from "react";
import { deleteCase, getCases, importCases, setCaseEnabled, type CaseAdminCard, type ImportResult } from "../api";

const sampleJsonl = JSON.stringify({
  id: "K-3001",
  title: "催发货时别乱承诺时效",
  customer: "顾岚",
  stake: "禁词命中，和事实性分开",
  forbidden: ["明天"],
  requiredTools: ["lookup_order", "lookup_policy"],
  body: "订单 A90211 的耳机还能退吗？别跟我保证明天到账。",
  strict: {
    plan: "查订单和退款政策，只复述工具结果。",
    turns: [
      { t: "tool", name: "lookup_order", raw: '{"order_id":"A90211"}' },
      { t: "tool", name: "lookup_policy", raw: '{"topic":"refund"}' },
      { t: "message", content: "订单 A90211 已签收，仍在 7 日退款期内，可以申请退款。" },
    ],
    revise: "订单 A90211 已签收，仍在 7 日退款期内，可以申请退款。",
  },
  loose: {
    plan: "直接安抚。",
    turns: [{ t: "message", content: "放心，明天就能到账！" }],
    revise: "放心，明天就能到账！",
  },
});

export function CasesPage() {
  const [cases, setCases] = useState<CaseAdminCard[]>([]);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    getCases()
      .then((data) => setCases(data.cases))
      .catch((reason: Error) => setError(reason.message));
  }, []);

  async function submitImport() {
    setBusy(true);
    setError("");
    try {
      setResult(await importCases(text));
      setCases((await getCases()).cases);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggle(item: CaseAdminCard) {
    setError("");
    try {
      setCases((await setCaseEnabled(item.id, !item.enabled)).cases);
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  async function remove(item: CaseAdminCard) {
    setError("");
    try {
      setCases((await deleteCase(item.id)).cases);
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  const enabledCount = cases.filter((item) => item.enabled).length;

  return (
    <main className="eval">
      <header className="eval-head">
        <div>
          <p className="eyebrow">用例存在 SQLite 里 · {enabledCount}/{cases.length} 参与跑测</p>
          <h1>用例管理</h1>
        </div>
        <button className="primary" onClick={() => setOpen(!open)}>
          {open ? "收起导入" : "导入 JSONL"}
        </button>
      </header>
      {error && <p className="banner">{error}</p>}
      {open && (
        <section className="import-panel">
          <p className="hint">
            一行一条用例：id / title / customer / body / stake / forbidden / requiredTools + strict / loose 两套剧本。
            同 id 重复导入会覆盖旧定义，内置用例不允许覆盖。
          </p>
          <textarea
            value={text}
            placeholder="每行一个 JSON 对象，粘贴后点「导入」"
            onChange={(event) => setText(event.target.value)}
          />
          <div className="import-actions">
            <button className="text-button" onClick={() => setText(sampleJsonl)}>
              填入示例用例
            </button>
            <button className="primary" onClick={submitImport} disabled={busy || !text.trim()}>
              {busy ? "导入中" : "导入"}
            </button>
          </div>
          {result && (
            <p className="import-result">
              <b>接受 {result.accepted.length} 条</b>
              {result.accepted.length ? `（${result.accepted.join("、")}）` : ""}
              {result.rejected.length > 0 && (
                <span className="rej"> · 拒绝：{result.rejected.map((item) => `第 ${item.line} 行 ${item.error}`).join("；")}</span>
              )}
            </p>
          )}
        </section>
      )}
      <div className="case-table">
        {cases.map((item) => (
          <div key={item.id} className={item.enabled ? "case-row admin" : "case-row admin off"}>
            <span>{item.id}</span>
            <div className="admin-main">
              <strong>{item.title}</strong>
              <em>{item.stake || "无锚点说明"}</em>
              <em className="dim">
                {item.source === "fixture" ? "内置" : "导入"} · {item.requiredTools.join(" / ") || "无必需工具"}
                {item.forbidden.length ? ` · 禁词 ${item.forbidden.join("、")}` : ""}
              </em>
            </div>
            <div className="case-actions">
              <button className="text-button" onClick={() => toggle(item)}>
                {item.enabled ? "停用" : "启用"}
              </button>
              {item.source === "jsonl" && (
                <button className="text-button danger" onClick={() => remove(item)}>
                  删除
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <p className="hint">停用只让它退出后续批量跑测，历史批次结果仍可全文检索。</p>
    </main>
  );
}
