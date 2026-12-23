import assert from "node:assert/strict";
import test from "node:test";
import { TokenBucket, rateLimitedPool, runPool } from "./queue.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("runPool processes every item once and never exceeds the concurrency limit", async () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  const seen = new Set<number>();
  let inFlight = 0;
  let peak = 0;
  await runPool(items, 3, async (item) => {
    seen.add(item);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await sleep(5);
    inFlight -= 1;
  });
  assert.equal(seen.size, 10);
  assert.ok(peak <= 3, `并发峰值 ${peak} 不应超过上限 3`);
  assert.equal(peak, 3, "任务量充足时应吃满并发");
});

test("token bucket paces starts instead of letting everything burst at once", async () => {
  const bucket = new TokenBucket(2, 20);
  const starts: number[] = [];
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      await bucket.take();
      starts.push(Date.now() - t0);
    }),
  );
  const last = Math.max(...starts);
  // 容量 2 先放行，其余 4 个按 20/s 补充 ≈ 200ms 才能全部起飞
  assert.ok(last >= 100, `6 个令牌在容量 2 / 补充 20 每秒下应被拉开（实际 ${last}ms）`);
  assert.ok(last < 2000, "限流不应把节奏拖到病态");
});

test("rateLimitedPool combines the pool cap with the bucket pacing", async () => {
  const bucket = new TokenBucket(2, 40);
  const items = Array.from({ length: 8 }, (_, i) => i);
  let done = 0;
  let inFlight = 0;
  let peak = 0;
  const t0 = Date.now();
  await rateLimitedPool(items, 3, bucket, async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await sleep(10);
    inFlight -= 1;
    done += 1;
  });
  assert.equal(done, 8);
  assert.ok(peak <= 3);
  assert.ok(Date.now() - t0 >= 50, "超过桶容量的任务应被限流拖后");
});
