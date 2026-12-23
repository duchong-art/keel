import { NavLink, Route, Routes } from "react-router-dom";
import { CasesPage } from "./pages/CasesPage";
import { EvalPage } from "./pages/EvalPage";
import { GoldPage } from "./pages/GoldPage";
import { MethodPage } from "./pages/MethodPage";
import { RubricPage } from "./pages/RubricPage";
import { RunPage } from "./pages/RunPage";
import { ToolsPage } from "./pages/ToolsPage";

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
        <nav>
          <NavLink to="/" end>
            运行
          </NavLink>
          <NavLink to="/cases">用例</NavLink>
          <NavLink to="/evals">评测</NavLink>
          <NavLink to="/rubrics">Rubric</NavLink>
          <NavLink to="/gold">金标</NavLink>
          <NavLink to="/tools">工具</NavLink>
          <NavLink to="/method">怎么讲</NavLink>
        </nav>
      </header>
      <Routes>
        <Route path="/" element={<RunPage />} />
        <Route path="/cases" element={<CasesPage />} />
        <Route path="/evals" element={<EvalPage />} />
        <Route path="/rubrics" element={<RubricPage />} />
        <Route path="/gold" element={<GoldPage />} />
        <Route path="/tools" element={<ToolsPage />} />
        <Route path="/method" element={<MethodPage />} />
      </Routes>
    </div>
  );
}
