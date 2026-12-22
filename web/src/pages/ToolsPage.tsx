import { useEffect, useState } from "react";
import type { ToolSpec } from "../../../src/shared/types";
import { getTools } from "../api";

export function ToolsPage() {
  const [tools, setTools] = useState<ToolSpec[]>([]);
  const [writes, setWrites] = useState<{ key: string; result: Record<string, unknown> }[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    getTools()
      .then((data) => {
        setTools(data.tools);
        setWrites(data.writes);
      })
      .catch((reason: Error) => setError(reason.message));
  }, []);

  return (
    <main className="doc">
      <p className="eyebrow">模型能看见契约，看不见钥匙</p>
      <h1>三个工具，一条写路径</h1>
      <p className="lede">
        查订单和查政策是只读的。改地址是唯一的写操作：参数先过 Schema，幂等键由运行时按 runId、工具名和参数派生，不让模型自己编。
      </p>
      {error && <p className="banner">{error}</p>}
      <div className="tool-grid">
        {tools.map((tool) => (
          <article key={tool.name}>
            <header>
              <b>{tool.title}</b>
              <code>{tool.name}</code>
              {tool.write && <span className="tag">写</span>}
            </header>
            <p>{tool.description}</p>
            <pre>{JSON.stringify(tool.schema, null, 2)}</pre>
          </article>
        ))}
        <article>
          <header><b>运行时策略</b></header>
          <ul>
            <li>Markdown 围栏会先剥掉，再 JSON.parse，再做 Schema 校验。</li>
            <li>参数不合法时，把结构化错误交回模型，最多再试 2 次。</li>
            <li>写操作超时后用同一把幂等键重放。命中缓存就不再写第二遍。</li>
            <li>批评器不调用模型。它只对照工具证据和用户禁词。</li>
          </ul>
        </article>
      </div>
      <h2>这个进程里的写入</h2>
      {writes.length === 0 && <p className="lede">播放 K-2033 之后，这里会出现被折叠的那一次地址修改。</p>}
      <ul className="writes">
        {writes.map((write) => (
          <li key={write.key}>
            <code>{write.key}</code>
            <span>{JSON.stringify(write.result)}</span>
          </li>
        ))}
      </ul>
    </main>
  );
}
