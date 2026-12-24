import { useEffect, useState } from "react";
import { NavLink, Route, Routes } from "react-router-dom";
import { getSuites } from "./api";
import { AttribPage } from "./pages/AttribPage";
import { CasesPage } from "./pages/CasesPage";
import { EvalPage } from "./pages/EvalPage";
import { GoldPage } from "./pages/GoldPage";
import { MethodPage } from "./pages/MethodPage";
import { RubricPage } from "./pages/RubricPage";
import { RunPage } from "./pages/RunPage";
import { ToolsPage } from "./pages/ToolsPage";
import { pickSuite, setSuites, useSuiteLedger } from "./suite";

/** 评测内核是多场景的：切到外部场景后，评测 / Rubric / 金标 / 归因几页读的就是那个场景的账本。 */
function SuitePicker() {
  const { key, list, externals } = useSuiteLedger();
  const [error, setError] = useState("");

  useEffect(() => {
    getSuites()
      .then(setSuites)
      .catch((reason: Error) => setError(reason.message));
  }, []);

  if (error) return <span className="suite-picker dim">内核未连接</span>;

  return (
    <div className="suite-picker">
      <label>
        <span>账本场景</span>
        <select value={key} onChange={(event) => pickSuite(event.target.value)}>
          {list.map((item) => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <span className={externals.length ? "chip good" : "chip"}>{externals.length ? `${externals.length} 个外部场景接入` : "仅本场景"}</span>
    </div>
  );
}

export function App() {
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="mark">K</span>
          <div>
            <strong>Keel</strong>
            <small>玻璃盒 Agent 工作台</small>
          </div>
        </div>
        <div className="topbar-right">
          <nav>
            <NavLink to="/" end>
              运行
            </NavLink>
            <NavLink to="/cases">用例</NavLink>
            <NavLink to="/evals">评测</NavLink>
            <NavLink to="/rubrics">Rubric</NavLink>
            <NavLink to="/gold">金标</NavLink>
            <NavLink to="/attrib">归因</NavLink>
            <NavLink to="/tools">工具</NavLink>
            <NavLink to="/method">怎么讲</NavLink>
          </nav>
          <SuitePicker />
        </div>
      </header>
      <Routes>
        <Route path="/" element={<RunPage />} />
        <Route path="/cases" element={<CasesPage />} />
        <Route path="/evals" element={<EvalPage />} />
        <Route path="/rubrics" element={<RubricPage />} />
        <Route path="/gold" element={<GoldPage />} />
        <Route path="/attrib" element={<AttribPage />} />
        <Route path="/tools" element={<ToolsPage />} />
        <Route path="/method" element={<MethodPage />} />
      </Routes>
    </div>
  );
}
