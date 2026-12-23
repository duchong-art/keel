import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { randomUUID } from "node:crypto";
import type { Profile, RunSummary, Ticket } from "../shared/types.js";
import { backfillCaseIndex, createBatch, db, hasRuns, latestBatch, latestRun, saveEvalResult, saveRun, saveVote } from "./db.js";
import { scripts, scriptById } from "./fixtures.js";
import { executeRun } from "./runtime.js";
import { searchCases } from "./search.js";
import { scoreRun } from "./score.js";
import { getSettings, updateSettings } from "./settings.js";
import { listWrites, toolSpecs } from "./tools.js";

const app = new Hono();
app.use("/api/*", cors());

function ticketOf(id: string): Ticket | undefined {
  const script = scriptById(id);
  if (!script) return undefined;
  const { strict: _strict, loose: _loose, ...ticket } = script;
  return ticket;
}

app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/tickets", (c) => {
  return c.json(
    scripts.map((script) => ({
      id: script.id,
      title: script.title,
      customer: script.customer,
      stake: script.stake,
    })),
  );
});

app.get("/api/tickets/:id", (c) => {
  const ticket = ticketOf(c.req.param("id"));
  if (!ticket) return c.json({ error: "工单不存在" }, 404);
  const latest = latestRun(ticket.id);
  return c.json({ ticket, run: latest?.run ?? null, events: latest?.events ?? [] });
});

app.get("/api/tools", (c) => c.json({ tools: toolSpecs, writes: listWrites() }));

app.get("/api/settings", (c) => {
  const settings = getSettings();
  return c.json({ baseUrl: settings.baseUrl, model: settings.model, hasKey: Boolean(settings.apiKey) });
});

app.post("/api/settings", async (c) => {
  const body = await c.req.json<{ baseUrl?: string; model?: string; apiKey?: string }>();
  return c.json(updateSettings(body));
});

app.get("/api/evals", (c) => {
  const cases = scripts.map((script) => ({
    id: script.id,
    title: script.title,
    customer: script.customer,
    stake: script.stake,
  }));
  return c.json({ cases, batch: latestBatch() });
});

app.post("/api/evals", async (c) => {
  const batch = await runEvalBatch();
  return c.json(batch);
});

app.get("/api/cases/search", (c) => {
  const q = c.req.query("q") ?? "";
  const raw = Number(c.req.query("limit"));
  const hits = searchCases(db, q, Number.isFinite(raw) ? raw : 10);
  return c.json({ query: q, hits });
});

app.post("/api/votes", async (c) => {
  const body = await c.req.json<{ batchId?: string; caseId?: string; vote?: string; note?: string }>();
  const batch = latestBatch();
  const batchId = body.batchId || batch?.id;
  if (!batchId || !body.caseId || !body.vote) return c.json({ error: "缺少裁决字段" }, 400);
  if (!["left", "same", "right"].includes(body.vote)) return c.json({ error: "裁决不合法" }, 400);
  saveVote(batchId, body.caseId, body.vote, body.note?.slice(0, 500) ?? "");
  return c.json(latestBatch());
});

app.post("/api/runs", async (c) => {
  const body = await c.req.json<{ ticketId?: string; profile?: Profile }>();
  const ticket = ticketOf(body.ticketId ?? "");
  if (!ticket) return c.json({ error: "工单不存在" }, 404);
  const profile: Profile = body.profile === "loose" || body.profile === "live" ? body.profile : "strict";
  if (profile === "live" && !getSettings().apiKey) {
    return c.json({ error: "真实模型还没有密钥。可先用严格演示或松散对照。" }, 400);
  }

  return streamSSE(c, async (stream) => {
    const runId = `run_${randomUUID().slice(0, 8)}`;
    const result = await executeRun({
      ticket,
      profile,
      runId,
      emit: async (item) => {
        if (item.channel === "token") {
          await stream.writeSSE({ event: "token", data: JSON.stringify({ text: item.text }) });
          return;
        }
        await stream.writeSSE({ event: "trace", data: JSON.stringify(item.event) });
      },
    });
    const summary: RunSummary = {
      id: runId,
      ticketId: ticket.id,
      profile,
      model: result.model,
      reply: result.reply,
      draft: result.draft,
      metrics: result.metrics,
      createdAt: new Date().toISOString(),
    };
    saveRun(summary, result.events);
    await stream.writeSSE({ event: "done", data: JSON.stringify({ runId }) });
  });
});

async function runEvalBatch() {
  const batchId = `batch_${randomUUID().slice(0, 8)}`;
  const createdAt = new Date().toISOString();
  createBatch(batchId, createdAt);
  for (const script of scripts) {
    const { strict: _strict, loose: _loose, ...ticket } = script;
    for (const profile of ["strict", "loose"] as const) {
      const runId = `eval_${randomUUID().slice(0, 8)}`;
      const result = await executeRun({ ticket, profile, runId, fast: true });
      const scored = scoreRun({ reply: result.reply, requiredTools: ticket.requiredTools, metrics: result.metrics });
      saveEvalResult({
        batchId,
        caseId: ticket.id,
        title: ticket.title,
        profile,
        model: result.model,
        reply: result.reply,
        draft: result.draft,
        metrics: result.metrics,
        scores: scored.scores,
        tags: scored.tags,
      });
    }
  }
  return latestBatch();
}

async function seed() {
  if (hasRuns()) return;
  for (const script of scripts) {
    const { strict: _strict, loose: _loose, ...ticket } = script;
    const runId = `seed_${ticket.id.toLowerCase()}`;
    const result = await executeRun({ ticket, profile: "strict", runId, fast: true });
    saveRun(
      {
        id: runId,
        ticketId: ticket.id,
        profile: "strict",
        model: result.model,
        reply: result.reply,
        draft: result.draft,
        metrics: result.metrics,
        createdAt: new Date().toISOString(),
      },
      result.events,
    );
  }
  await runEvalBatch();
}

backfillCaseIndex();
await seed();

serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" }, () => {
  console.log("Keel API  http://127.0.0.1:8787");
});
