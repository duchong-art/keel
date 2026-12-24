import assert from "node:assert/strict";
import test from "node:test";
import { loadOpsContract } from "./opsclient.js";
import { chatSummary, createSession, ensureDemoSession, framesAfter, getSession, listSessions, resetChat, runTurn, splitChunks } from "./chat.js";

/**
 * 传输层的三条承诺要能被反复演示：分片按码点切、乱序与重复只发生在帧序列里、
 * 游标之后的日志一条不漏。这些断言就是那三句话的机器版本。
 */

// 服务启动时会装载契约，测试进程里得自己装载一次，否则 runTurn 打不到工具
loadOpsContract();

const created: string[] = [];

function session() {
  const id = createSession("web", "guarded", "测试会话 · 用完即删");
  created.push(id);
  return id;
}

test.afterEach(() => {
  while (created.length) resetChat(created.pop());
});

test("chunks split by code point, so an emoji never arrives as half a character", () => {
  const text = "水位🙂很高了𠮷";
  const chunks = splitChunks(text, 2);
  assert.equal(chunks.map((chunk) => chunk.text).join(""), text);
  assert.equal(chunks.length, Math.ceil(Array.from(text).length / 2));
  for (const chunk of chunks) {
    const units = Array.from(chunk.text).length;
    assert.ok(units <= 2);
    assert.equal(chunk.text, String.fromCodePoint(...[...chunk.text].map((char) => char.codePointAt(0) as number)));
    assert.equal(Buffer.from(chunk.text, "utf8").toString("utf8"), chunk.text);
  }
  assert.deepEqual(splitChunks("", 5), []);
});

test("one turn stamps every event with a monotonic session-level seq", async () => {
  const id = session();
  const { turn, result } = await runTurn({ sessionId: id, question: "i-hz-log-03 的 /var/log 还能撑几天？", channel: "web", profile: "guarded", fast: true });
  const seqs = result.events.map((event) => event.seq);
  assert.equal(seqs.length, new Set(seqs).size, "同一个会话里 seq 不该重复");
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "seq 应该递增");
  assert.equal(turn.lastSeq, Math.max(...seqs));
  const stored = getSession(id, true);
  assert.equal(stored?.turns[0]?.events?.length, seqs.length);
  assert.equal(stored?.turns[0]?.metrics.chunks, splitChunks(turn.reply).length);
});

test("chaos reorders and repeats chunks but never changes what they concatenate to", async () => {
  const id = session();
  const { turn } = await runTurn({ sessionId: id, question: "杭州这边哪台机器磁盘最危险？", channel: "h5", profile: "guarded", fast: true });
  const clean = framesAfter(id, 0, false);
  const dirty = framesAfter(id, 0, true);
  const key = (frame: (typeof clean)[number]) => `${frame.seq}:${frame.chunk?.index ?? "-"}`;

  const cleanKeys = clean.map(key);
  const dirtyKeys = dirty.map(key);
  assert.ok(new Set(dirtyKeys).size < dirtyKeys.length, "chaos 应当重发过某个分片");
  assert.deepEqual([...new Set(dirtyKeys)].sort(), [...new Set(cleanKeys)].sort(), "重发之外不该凭空多出分片");
  const order = (frame: (typeof clean)[number]) => (frame.chunk ? frame.chunk.index : Number.MAX_SAFE_INTEGER);
  for (let index = 1; index < clean.length; index += 1) {
    const prev = clean[index - 1];
    const next = clean[index];
    assert.ok(next.seq > prev.seq || (next.seq === prev.seq && order(next) >= order(prev)), "不打乱时帧应按 seq 与分片序号递增");
  }

  const assemble = (frames: typeof clean) => {
    const parts: (string | undefined)[] = [];
    for (const frame of frames) if (frame.chunk) parts[frame.chunk.index] ??= frame.chunk.text;
    return parts.filter((item): item is string => item !== undefined).join("");
  };
  assert.equal(assemble(clean), turn.reply);
  assert.equal(assemble(dirty), turn.reply, "乱序与重发之后拼回来的还是同一句");
});

test("a cursor resumes exactly where the client stopped", async () => {
  const id = session();
  const first = await runTurn({ sessionId: id, question: "i-hz-log-03 的 /var/log 还能撑几天？", channel: "web", profile: "guarded", fast: true });
  const stop = Math.floor(first.turn.lastSeq / 2);
  const tail = framesAfter(id, stop, false);
  assert.ok(tail.length);
  assert.ok(tail.every((frame) => frame.seq > stop), "since 之前的帧不该重发");
  const head = framesAfter(id, 0, false).filter((frame) => frame.seq <= stop);
  assert.equal(head.length + tail.length, framesAfter(id, 0, false).length);
});

test("summary numbers are numbers, not NaN", async () => {
  const id = session();
  await runTurn({ sessionId: id, question: "2026-12 哪些机器在白花钱？", channel: "web", profile: "guarded", fast: true });
  await runTurn({ sessionId: id, question: "i-hz-log-03 的 /var/log 还能撑几天？", channel: "plugin", profile: "guarded", fast: true });
  const summary = chatSummary(id);
  assert.ok(summary);
  assert.equal(summary.turns, 2);
  assert.deepEqual(summary.channels.sort(), ["plugin", "web"]);
  for (const [key, value] of Object.entries(summary.totals)) {
    assert.equal(Number.isFinite(value), true, `${key} 累加出了 NaN`);
  }
  assert.ok(summary.totals.chunks > 0);
  assert.equal(JSON.parse(JSON.stringify(summary)).totals.repairs, summary.totals.repairs);
});

test("context lives on the server, so another channel sees the same turns", async () => {
  const id = session();
  await runTurn({ sessionId: id, question: "i-hz-log-03 的 /var/log 还能撑几天？", channel: "web", profile: "guarded", fast: true });
  await runTurn({ sessionId: id, question: "那台机器的 /data 呢？", channel: "h5", profile: "guarded", fast: true });
  const session2 = getSession(id);
  assert.equal(session2?.turns.map((turn) => turn.channel).join(","), "web,h5");
  assert.equal(session2?.turns.length, 2);
});

test("reset clears one session without touching the others", async () => {
  const keep = session();
  const drop = session();
  await runTurn({ sessionId: keep, question: "杭州这边哪台机器磁盘最危险？", channel: "web", profile: "guarded", fast: true });
  await runTurn({ sessionId: drop, question: "杭州这边哪台机器磁盘最危险？", channel: "web", profile: "guarded", fast: true });
  resetChat(drop);
  assert.equal(getSession(drop), null);
  assert.equal(getSession(keep)?.turns.length, 1);
  created.splice(created.indexOf(keep), 1);
  resetChat(keep);
  assert.equal(listSessions(50).some((item) => item.id === keep), false);
});

test("the demo session is reused instead of piling up", () => {
  const already = listSessions(50).some((item) => item.profile === "raw");
  const first = ensureDemoSession("raw");
  const again = ensureDemoSession("raw");
  assert.equal(first, again);
  // 只有这个测试自己建出来的会话才删掉，别把别人正在看的值班会话清了
  if (!already) resetChat(first);
});
