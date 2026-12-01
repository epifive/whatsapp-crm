import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { isMysql } from "@/lib/db-provider";
import { publish, realtimeProcess } from "@/lib/realtime";
import { MysqlQueue } from "@/server/mysql-queue";
import { QUEUE_POLICIES } from "@/server/queue";

// Through a remote database every query takes a while
const POLL = { timeout: 30_000, interval: 250 };

/** The MySQL-only tables for real (runs when TEST_DATABASE_URL is a mysql:// database) */
describe.skipIf(!isMysql())("MySQL queue, realtime and counters", () => {
  const prefix = `test.${Date.now()}.`;

  beforeEach(async () => {
    await db.$executeRaw`DELETE FROM wacrm_job WHERE name LIKE ${`${prefix}%`}`;
  });
  afterAll(async () => {
    await db.$executeRaw`DELETE FROM wacrm_job WHERE name LIKE ${`${prefix}%`}`;
    await db.$executeRaw`DELETE FROM wacrm_sequence WHERE name LIKE ${`cron:${prefix}%`}`;
    await db.$disconnect();
  });

  it("runs jobs, retries failures and drops finished ones", async () => {
    const q = new MysqlQueue({ pollSeconds: 60 });
    const name = `${prefix}work`;
    const runs: number[] = [];
    await q.work<{ n: number }>(name, { localConcurrency: 3 }, async ([job]) => {
      runs.push(job!.data.n);
      if (job!.data.n === 3) throw new Error("third fails");
    });
    for (const n of [1, 2, 3]) await q.send(name, { n }, { retryLimit: 1, retryDelay: 60 });
    await q.send(name, { n: 4 }, { startAfter: 3600 });
    await q.poll();
    await expect.poll(async () => Number((await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) AS c FROM wacrm_job WHERE name = ${name}`)[0]!.c), POLL).toBe(2);
    expect(runs.sort()).toEqual([1, 2, 3]);
    const left = await db.$queryRaw<{ state: string; retryCount: number; lastError: string | null }[]>`
      SELECT state, retry_count AS retryCount, last_error AS lastError FROM wacrm_job WHERE name = ${name} ORDER BY start_after`;
    expect(left.map((r) => [r.state, Number(r.retryCount), r.lastError])).toEqual([
      ["created", 1, "third fails"], // retried in 60 s
      ["created", 0, null], // the delayed job
    ]);
    await q.stop();
  });

  it("keeps one queued job per key (stately) and runs a key's jobs in order (key_strict_fifo)", async () => {
    const q = new MysqlQueue({ policies: { ...QUEUE_POLICIES, [`${prefix}stately`]: "stately", [`${prefix}fifo`]: "key_strict_fifo" }, pollSeconds: 60 });
    expect(await q.send(`${prefix}stately`, { a: 1 }, { singletonKey: "k" })).toBeTruthy();
    expect(await q.send(`${prefix}stately`, { a: 2 }, { singletonKey: "k" })).toBeNull();
    expect(await q.send(`${prefix}stately`, { a: 3 }, { singletonKey: "other" })).toBeTruthy();

    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await q.work<{ m: string }>(`${prefix}fifo`, { localConcurrency: 5 }, async ([job]) => {
      order.push(job!.data.m);
      if (job!.data.m === "a1") await gate;
    });
    for (const m of ["a1", "a2", "b1"]) {
      await q.send(`${prefix}fifo`, { m }, { singletonKey: m[0] });
      await new Promise((r) => setTimeout(r, 5));
    }
    await q.poll();
    // a2 waits for a1; b1 (another chat) doesn't
    await expect.poll(() => [...order].sort(), POLL).toEqual(["a1", "b1"]);
    release();
    await expect.poll(() => order, POLL).toContain("a2");
    expect(order.indexOf("a2")).toBeGreaterThan(order.indexOf("a1"));
    await q.stop();
  });

  it("queues a cron run once per minute across workers", async () => {
    const a = new MysqlQueue();
    const b = new MysqlQueue();
    const name = `${prefix}cron`;
    await a.schedule(name, "* * * * *");
    await b.schedule(name, "* * * * *");
    const at = new Date();
    await Promise.all([a.tickCron(at), b.tickCron(at)]);
    const [row] = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) AS c FROM wacrm_job WHERE name = ${name}`;
    expect(Number(row!.c)).toBe(1);
  });

  it("stores realtime events for other processes", async () => {
    const before = await db.$queryRaw<{ id: bigint | null }[]>`SELECT MAX(id) AS id FROM wacrm_realtime`;
    await publish("org:test", "test.event", { x: 1 });
    const rows = await db.$queryRaw<{ origin: string; payload: string }[]>`SELECT origin, payload FROM wacrm_realtime WHERE id > ${before[0]!.id ?? 0}`;
    expect(rows.map((r) => [r.origin, JSON.parse(r.payload)])).toEqual([[realtimeProcess().origin, { room: "org:test", event: "test.event", data: { x: 1 } }]]);
  });
});
