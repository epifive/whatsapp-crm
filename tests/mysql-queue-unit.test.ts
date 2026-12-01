import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The MySQL job queue without a database: `db` is replaced by a fake that records each raw query
 * and answers the few SELECTs the queue makes. tests/mysql-queue-db.test.ts runs it for real.
 */
type Call = { sql: string; values: unknown[] };
const calls: Call[] = [];
let answer: (sql: string, values: unknown[]) => unknown = () => [];

vi.mock("@/lib/db", () => {
  const record = (strings: TemplateStringsArray, values: unknown[]) => {
    const sql = strings.join("?").replace(/\s+/g, " ").trim();
    calls.push({ sql, values });
    return answer(sql, values);
  };
  return {
    db: {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => (record(strings, values) as number | undefined) ?? 1,
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => record(strings, values) ?? [],
    },
  };
});

const { MysqlQueue, cronMatches, parseCron, retryDelaySeconds, startAfterDate } = await import("@/server/mysql-queue");
const { enqueue, getQueue, QUEUE_POLICIES } = await import("@/server/queue");

beforeEach(() => {
  calls.length = 0;
  answer = () => undefined;
});
afterEach(() => {
  vi.unstubAllEnvs();
  globalThis.__wacrmBoss = undefined;
});

describe("MySQL queue fallback", () => {
  it("is what the web app sends to on MySQL, and enqueue never needs pg-boss", async () => {
    vi.stubEnv("DATABASE_URL", "mysql://u:p@127.0.0.1:1/none");
    globalThis.__wacrmBoss = undefined;
    expect(await getQueue()).toBeInstanceOf(MysqlQueue);
    const id = await enqueue("message.send", { messageId: "m1" }, { startAfter: 30 });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const insert = calls.find((c) => c.sql.startsWith("INSERT INTO wacrm_job"))!;
    expect(insert.values.slice(1, 7)).toEqual(["message.send", '{"messageId":"m1"}', null, 3, 10, true]);
    const startAfter = insert.values[7] as Date;
    expect(startAfter.getTime() - Date.now()).toBeGreaterThan(25_000);
  });

  it("keeps one waiting job per key on stately queues", async () => {
    const q = new MysqlQueue({ policies: QUEUE_POLICIES });
    answer = (sql) => (sql.startsWith("INSERT") ? 0 : undefined);
    expect(await q.send("campaign.dispatch", { campaignId: "c1" }, { singletonKey: "c1" })).toBeNull();
    expect(calls[0]!.sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM wacrm_job WHERE name = ? AND singleton_key = ? AND state = 'created')");
    answer = () => 1;
    expect(await q.send("campaign.dispatch", { campaignId: "c1" }, { singletonKey: "c1" })).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("claims due jobs, runs them, deletes finished ones and retries failures with backoff", async () => {
    const q = new MysqlQueue({ policies: QUEUE_POLICIES });
    const seen: unknown[] = [];
    await q.work<{ n: number }>("contacts.import", { localConcurrency: 2 }, async ([job]) => {
      seen.push(job!.data);
      if (job!.data.n === 2) throw new Error("boom");
    });
    answer = (sql) => {
      if (sql.startsWith("SELECT name, COUNT(*)")) return [{ name: "contacts.import", n: BigInt(2) }];
      if (sql.startsWith("SELECT id FROM wacrm_job")) return [{ id: "j1" }, { id: "j2" }];
      if (sql.startsWith("UPDATE wacrm_job SET state = 'active'")) return 1;
      if (sql.startsWith("SELECT id, name, data")) return [{ id: "j1", name: "contacts.import", data: '{"n":1}', retryCount: 0 }, { id: "j2", name: "contacts.import", data: { n: 2 }, retryCount: 1 }];
      if (sql.startsWith("SELECT retry_limit")) return [{ retryLimit: 3, retryDelay: 10, retryBackoff: 1, retryCount: 1 }];
      return undefined;
    };
    await q.poll();
    await vi.waitFor(() => expect(calls.some((c) => c.sql.startsWith("UPDATE wacrm_job SET state = 'created', retry_count = retry_count + 1"))).toBe(true));
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    expect(calls.find((c) => c.sql.startsWith("DELETE FROM wacrm_job WHERE id"))!.values).toEqual(["j1"]);
    const retry = calls.find((c) => c.sql.includes("retry_count = retry_count + 1"))!;
    // retry 2 of 3, backoff: 10 s × 2¹
    expect((retry.values[0] as Date).getTime() - Date.now()).toBeGreaterThan(15_000);
    expect(retry.values).toContain("boom");
    await q.stop();
  });

  it("only takes the oldest job per key on key_strict_fifo queues", async () => {
    const q = new MysqlQueue({ policies: QUEUE_POLICIES });
    await q.work("flow.inbound", async () => undefined);
    answer = (sql) => (sql.startsWith("SELECT name, COUNT(*)") ? [{ name: "flow.inbound", n: 1 }] : undefined);
    await q.poll();
    const select = calls.find((c) => c.sql.startsWith("SELECT j.id FROM wacrm_job j"))!;
    expect(select.sql).toContain("b.state = 'active' OR (b.state = 'created' AND (b.created_at < j.created_at");
    await q.stop();
  });

  it("queues each cron run once, from the worker that moves the counter", async () => {
    const q = new MysqlQueue();
    await q.schedule("tasks.reminders", "* * * * *");
    await q.schedule("billing.lifecycle", "*/10 * * * *");
    answer = (sql) => (sql.startsWith("UPDATE wacrm_sequence") ? 1 : undefined);
    await q.tickCron(new Date("2026-12-01T10:07:30Z"));
    expect(calls.filter((c) => c.sql.startsWith("INSERT INTO wacrm_job")).map((c) => c.values[1])).toEqual(["tasks.reminders"]);
    calls.length = 0;
    answer = () => 0; // another worker already queued this minute
    await q.tickCron(new Date("2026-12-01T10:10:05Z"));
    expect(calls.filter((c) => c.sql.startsWith("INSERT INTO wacrm_job"))).toHaveLength(0);
    await expect(q.schedule("x", "every minute")).rejects.toThrow();
  });

  it("matches cron expressions in UTC", () => {
    const at = new Date("2026-12-01T09:00:00Z"); // Tuesday
    expect(cronMatches("* * * * *", at)).toBe(true);
    expect(cronMatches("*/10 * * * *", at)).toBe(true);
    expect(cronMatches("*/10 * * * *", new Date("2026-12-01T09:05:00Z"))).toBe(false);
    expect(cronMatches("0 */3 * * *", at)).toBe(true);
    expect(cronMatches("0 */3 * * *", new Date("2026-12-01T10:00:00Z"))).toBe(false);
    expect(cronMatches("23 3 * * *", new Date("2026-12-01T03:23:00Z"))).toBe(true);
    expect(cronMatches("0 9 * * 1-5", at)).toBe(true);
    expect(cronMatches("0 9 * * 0,6", at)).toBe(false);
    expect(cronMatches("0 9 15 * 2", at)).toBe(true); // day of month OR day of week
    expect(parseCron("0 0 * * 7").dow?.has(0)).toBe(true);
    expect(() => parseCron("61 * * * *")).toThrow();
  });

  it("computes retry delays and start times like pg-boss", () => {
    expect(retryDelaySeconds(10, 0, true)).toBe(10);
    expect(retryDelaySeconds(10, 3, true)).toBe(80);
    expect(retryDelaySeconds(10, 3, false)).toBe(10);
    expect(retryDelaySeconds(30, 20, true)).toBe(3600);
    const now = new Date("2026-12-01T00:00:00Z");
    expect(startAfterDate(undefined, now)).toEqual(now);
    expect(startAfterDate(900, now)).toEqual(new Date("2026-12-01T00:15:00Z"));
    expect(startAfterDate(new Date("2026-12-02T00:00:00Z"), now)).toEqual(new Date("2026-12-02T00:00:00Z"));
    expect(startAfterDate("2026-12-03T00:00:00Z", now)).toEqual(new Date("2026-12-03T00:00:00Z"));
  });
});
