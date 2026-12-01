import crypto from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import type { JobHandler, JobQueue, QueueJob, QueuePolicy, SendOptions, WorkOptions } from "./queue";

/**
 * The job queue on MySQL / MariaDB, where pg-boss (PostgreSQL only) can't run. Jobs are rows in
 * `wacrm_job` (prisma/mysql/schema.prisma): the web app and the worker insert them, the worker
 * polls for due jobs every QUEUE_POLL_SECONDS (default 2) and runs them.
 *
 * What the app uses from pg-boss works the same: delayed jobs, retries with exponential backoff,
 * cron schedules (UTC), the "stately" policy (one queued + one running job per singletonKey) and
 * "key_strict_fifo" (jobs with the same key run one at a time, oldest first).
 * Differences: jobs start up to a poll interval later (no LISTEN/NOTIFY), finished jobs are
 * deleted instead of archived, failed ones are kept 7 days, and there are no priorities or
 * dead-letter queues. Without a running worker (`npm run worker`) jobs just wait in the table.
 */

// Like pg-boss's default expiry: a job running longer is treated as failed (crashed worker)
const EXPIRE_MS = 15 * 60_000;
const KEEP_FAILED_MS = 7 * 86_400_000;
const MAX_RETRY_DELAY_S = 3600;

export function retryDelaySeconds(retryDelay: number, retryCount: number, backoff: boolean): number {
  return backoff ? Math.min(retryDelay * 2 ** retryCount, MAX_RETRY_DELAY_S) : retryDelay;
}

export function startAfterDate(value: SendOptions["startAfter"], now = new Date()): Date {
  if (value === undefined || value === null) return now;
  if (typeof value === "number") return new Date(now.getTime() + value * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? now : d;
}

// ───────────── Cron (5 fields, UTC): "*", "*/n", "a", "a-b", "a-b/n" and lists ─────────────

function cronField(spec: string, min: number, max: number): Set<number> | null {
  if (spec === "*") return null;
  const values = new Set<number>();
  for (const part of spec.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Unsupported cron field "${spec}"`);
    const from = m[1] === "*" ? min : Number(m[1]);
    const to = m[1] === "*" ? max : m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? max : from;
    const step = m[3] !== undefined ? Number(m[3]) : 1;
    if (from < min || to > max || from > to || step < 1) throw new Error(`Cron field "${spec}" is out of range`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expr: string) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron "${expr}" needs 5 fields`);
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const dows = cronField(dow, 0, 7);
  if (dows?.has(7)) dows.add(0);
  return { minute: cronField(minute, 0, 59), hour: cronField(hour, 0, 23), dom: cronField(dom, 1, 31), month: cronField(month, 1, 12), dow: dows };
}

export function cronMatches(expr: string, date: Date): boolean {
  const c = parseCron(expr);
  const ok = (set: Set<number> | null, v: number) => !set || set.has(v);
  if (!ok(c.minute, date.getUTCMinutes()) || !ok(c.hour, date.getUTCHours()) || !ok(c.month, date.getUTCMonth() + 1)) return false;
  // Standard cron: when both day fields are restricted, either may match
  if (c.dom && c.dow) return c.dom.has(date.getUTCDate()) || c.dow.has(date.getUTCDay());
  return ok(c.dom, date.getUTCDate()) && ok(c.dow, date.getUTCDay());
}

// ───────────── Queue ─────────────

interface Worker {
  handler: JobHandler<unknown>;
  concurrency: number;
  running: number;
}

const toJob = (row: { id: string; name: string; data: unknown; retryCount: unknown }): QueueJob<unknown> => ({
  id: row.id,
  name: row.name,
  // MariaDB keeps JSON as text
  data: typeof row.data === "string" ? JSON.parse(row.data) : row.data,
  retryCount: Number(row.retryCount),
});

export class MysqlQueue implements JobQueue {
  private readonly workers = new Map<string, Worker>();
  private readonly schedules = new Map<string, string>();
  private readonly runningIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly lockId = crypto.randomUUID();
  private started = false;
  private stopping = false;
  private polling = false;
  private kickTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: { policies?: Partial<Record<string, QueuePolicy>>; pollSeconds?: number } = {}) {}

  private policy(name: string) {
    return this.opts.policies?.[name];
  }

  /** Queues a job; null when a "stately" queue already has one waiting for this singletonKey */
  async send(name: string, data: object = {}, options: SendOptions = {}): Promise<string | null> {
    const id = crypto.randomUUID();
    const now = new Date();
    const startAfter = startAfterDate(options.startAfter, now);
    const key = options.singletonKey ?? null;
    const json = JSON.stringify(data ?? {});
    const retryLimit = Math.max(0, Math.trunc(options.retryLimit ?? 2));
    const retryDelay = Math.max(0, Math.trunc(options.retryDelay ?? 0));
    const backoff = options.retryBackoff ?? false;
    let inserted: number;
    if (key && this.policy(name) === "stately") {
      inserted = await db.$executeRaw`INSERT INTO wacrm_job (id, name, data, state, singleton_key, retry_limit, retry_delay, retry_backoff, retry_count, start_after, created_at)
        SELECT ${id}, ${name}, ${json}, 'created', ${key}, ${retryLimit}, ${retryDelay}, ${backoff}, 0, ${startAfter}, ${now} FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM wacrm_job WHERE name = ${name} AND singleton_key = ${key} AND state = 'created')`;
    } else {
      inserted = await db.$executeRaw`INSERT INTO wacrm_job (id, name, data, state, singleton_key, retry_limit, retry_delay, retry_backoff, retry_count, start_after, created_at)
        VALUES (${id}, ${name}, ${json}, 'created', ${key}, ${retryLimit}, ${retryDelay}, ${backoff}, 0, ${startAfter}, ${now})`;
    }
    if (inserted && this.started && this.workers.has(name) && startAfter <= now) this.kick();
    return inserted ? id : null;
  }

  async work<T>(name: string, optionsOrHandler: WorkOptions | JobHandler<T>, maybeHandler?: JobHandler<T>): Promise<string> {
    const handler = (typeof optionsOrHandler === "function" ? optionsOrHandler : maybeHandler) as JobHandler<unknown>;
    const options = typeof optionsOrHandler === "function" ? {} : optionsOrHandler;
    this.workers.set(name, { handler, concurrency: Math.max(1, options.localConcurrency ?? 1), running: 0 });
    if (this.started) this.kick();
    return name;
  }

  async schedule(name: string, cron: string): Promise<void> {
    parseCron(cron);
    this.schedules.set(name, cron);
  }

  async unschedule(name: string): Promise<void> {
    this.schedules.delete(name);
  }

  /** Starts polling, the cron clock and maintenance (the worker only; the web app just sends) */
  async start(): Promise<this> {
    if (this.started) return this;
    this.started = true;
    const pollMs = Math.max(250, (this.opts.pollSeconds ?? (Number(process.env.QUEUE_POLL_SECONDS) || 2)) * 1000);
    this.timers.push(setInterval(() => void this.poll(), pollMs));
    this.timers.push(setInterval(() => void this.maintain(), 60_000));
    const nextMinute = () => {
      const t = setTimeout(() => {
        void this.tickCron();
        nextMinute();
      }, 60_000 - (Date.now() % 60_000) + 500);
      this.timers.push(t);
    };
    nextMinute();
    this.kick();
    return this;
  }

  async stop(opts: { graceful?: boolean; timeout?: number } = {}): Promise<void> {
    this.stopping = true;
    for (const t of this.timers) clearTimeout(t);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (opts.graceful !== false && this.inFlight.size) {
      await Promise.race([Promise.allSettled([...this.inFlight]), new Promise((r) => setTimeout(r, opts.timeout ?? 20_000))]);
    }
  }

  /** Polls again shortly (a job finished or a due job was queued by this process) */
  private kick() {
    if (this.stopping || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.poll();
    }, 50);
  }

  async poll(): Promise<void> {
    if (this.polling || this.stopping || !this.workers.size) return;
    this.polling = true;
    try {
      const now = new Date();
      const due = await db.$queryRaw<{ name: string; n: bigint | number }[]>`
        SELECT name, COUNT(*) AS n FROM wacrm_job WHERE state = 'created' AND start_after <= ${now} GROUP BY name`;
      for (const row of due) {
        const w = this.workers.get(row.name);
        if (!w || w.running >= w.concurrency) continue;
        for (const job of await this.claim(row.name, Math.min(w.concurrency - w.running, Number(row.n)), now)) this.run(w, job);
      }
    } catch (err) {
      console.error("[queue] poll failed:", err instanceof Error ? err.message : err);
    } finally {
      this.polling = false;
    }
  }

  /** Marks up to `limit` due jobs of a queue as running for this worker and returns them */
  private async claim(name: string, limit: number, now: Date): Promise<QueueJob<unknown>[]> {
    const n = Prisma.raw(String(Math.max(1, Math.trunc(limit))));
    const policy = this.policy(name);
    let candidates: { id: string }[];
    if (policy === "key_strict_fifo") {
      // Only the oldest job of each key, and only while no job of that key runs
      candidates = await db.$queryRaw`
        SELECT j.id FROM wacrm_job j
        WHERE j.name = ${name} AND j.state = 'created' AND j.start_after <= ${now}
          AND NOT EXISTS (SELECT 1 FROM wacrm_job b WHERE b.name = j.name AND b.singleton_key = j.singleton_key AND b.id <> j.id
            AND (b.state = 'active' OR (b.state = 'created' AND (b.created_at < j.created_at OR (b.created_at = j.created_at AND b.id < j.id)))))
        ORDER BY j.created_at, j.id LIMIT ${n}`;
    } else if (policy === "stately") {
      candidates = await db.$queryRaw`
        SELECT j.id FROM wacrm_job j
        WHERE j.name = ${name} AND j.state = 'created' AND j.start_after <= ${now}
          AND NOT EXISTS (SELECT 1 FROM wacrm_job b WHERE b.name = j.name AND b.singleton_key = j.singleton_key AND b.state = 'active')
        ORDER BY j.start_after, j.created_at LIMIT ${n}`;
    } else {
      candidates = await db.$queryRaw`
        SELECT id FROM wacrm_job WHERE name = ${name} AND state = 'created' AND start_after <= ${now}
        ORDER BY start_after, created_at LIMIT ${n}`;
    }
    const claimed: string[] = [];
    for (const { id } of candidates) {
      // The state check makes the claim atomic: two workers can't both take a job
      const won = await db.$executeRaw`UPDATE wacrm_job SET state = 'active', started_at = ${new Date()}, locked_by = ${this.lockId} WHERE id = ${id} AND state = 'created'`;
      if (won === 1) claimed.push(id);
    }
    if (!claimed.length) return [];
    const rows = await db.$queryRaw<{ id: string; name: string; data: unknown; retryCount: unknown }[]>`
      SELECT id, name, data, retry_count AS retryCount FROM wacrm_job WHERE id IN (${Prisma.join(claimed)})`;
    return rows.map(toJob);
  }

  private run(w: Worker, job: QueueJob<unknown>) {
    w.running++;
    this.runningIds.add(job.id);
    const p = (async () => {
      try {
        await w.handler([job]);
        await db.$executeRaw`DELETE FROM wacrm_job WHERE id = ${job.id}`;
      } catch (err) {
        await this.fail(job.id, err).catch((e) => console.error(`[queue] couldn't record the failure of ${job.name} ${job.id}:`, e));
      } finally {
        w.running--;
        this.runningIds.delete(job.id);
        this.kick();
      }
    })();
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  /** Retries the job later (with backoff) or marks it failed once its retries are used up */
  private async fail(id: string, err: unknown) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 4000);
    const [row] = await db.$queryRaw<{ retryLimit: unknown; retryDelay: unknown; retryBackoff: unknown; retryCount: unknown }[]>`
      SELECT retry_limit AS retryLimit, retry_delay AS retryDelay, retry_backoff AS retryBackoff, retry_count AS retryCount FROM wacrm_job WHERE id = ${id}`;
    if (!row) return;
    const count = Number(row.retryCount);
    if (count < Number(row.retryLimit)) {
      const delay = retryDelaySeconds(Number(row.retryDelay), count, !!Number(row.retryBackoff));
      await db.$executeRaw`UPDATE wacrm_job SET state = 'created', retry_count = retry_count + 1, start_after = ${new Date(Date.now() + delay * 1000)},
        started_at = NULL, locked_by = NULL, last_error = ${message} WHERE id = ${id}`;
    } else {
      await db.$executeRaw`UPDATE wacrm_job SET state = 'failed', locked_by = NULL, last_error = ${message} WHERE id = ${id}`;
    }
  }

  /** Every minute: requeue jobs a crashed worker left running, drop old failed jobs */
  async maintain(): Promise<void> {
    try {
      const now = Date.now();
      const stale = await db.$queryRaw<{ id: string }[]>`SELECT id FROM wacrm_job WHERE state = 'active' AND started_at < ${new Date(now - EXPIRE_MS)}`;
      for (const { id } of stale) {
        if (!this.runningIds.has(id)) await this.fail(id, new Error("The job didn't finish within 15 minutes (the worker stopped?)."));
      }
      await db.$executeRaw`DELETE FROM wacrm_job WHERE state = 'failed' AND created_at < ${new Date(now - KEEP_FAILED_MS)}`;
    } catch (err) {
      console.error("[queue] maintenance failed:", err instanceof Error ? err.message : err);
    }
  }

  /** Queues the scheduled jobs due this minute; with several workers only one queues each run */
  async tickCron(at = new Date()): Promise<void> {
    const minute = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
    const stamp = minute.getTime() / 60_000;
    for (const [name, expr] of this.schedules) {
      try {
        if (!cronMatches(expr, minute)) continue;
        const key = `cron:${name}`;
        await db.$executeRaw`INSERT IGNORE INTO wacrm_sequence (name, value) VALUES (${key}, 0)`;
        const won = await db.$executeRaw`UPDATE wacrm_sequence SET value = ${stamp} WHERE name = ${key} AND value < ${stamp}`;
        if (won === 1) await this.send(name, {});
      } catch (err) {
        console.error(`[queue] schedule ${name} failed:`, err instanceof Error ? err.message : err);
      }
    }
  }
}
