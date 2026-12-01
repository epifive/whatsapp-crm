import { PgBoss } from "pg-boss";
import { isMysql } from "@/lib/db-provider";
import { MysqlQueue } from "./mysql-queue";

/** Job queues. All are created by the worker; the web app only sends to them. */
export const QUEUES = {
  heartbeat: "system.heartbeat",
  outboundSend: "message.send", // { messageId }
  officialInbound: "official.inbound", // { accountId, payload }
  mediaDownload: "media.download", // { messageId }
  contactImport: "contacts.import", // { importId }
  taskReminders: "tasks.reminders", // cron, every minute
  campaignStart: "campaign.start", // { campaignId }
  campaignDispatch: "campaign.dispatch", // { campaignId } one queued/active job per campaign
  campaignScheduler: "campaign.scheduler", // cron, every minute
  flowInbound: "flow.inbound", // { messageId } FIFO per conversation
  flowResume: "flow.resume", // { sessionId, nodeId } after a delay step
  flowStart: "flow.start", // { flowId, conversationId, variables } manual / API start
  automationHousekeeping: "automation.housekeeping", // cron: expire sessions, prune webhook logs
  webhookDeliver: "webhook.deliver", // { endpointId, event, data, deliveryId }
  billingLifecycle: "billing.lifecycle", // cron: trial/period ends, reminders, abandoned checkouts
  demoReset: "demo.reset", // cron, live demo only (DEMO_MODE=true)
} as const;

// Queues whose jobs must start immediately (chat replies, incoming messages)
export const NOTIFY_QUEUES = [
  QUEUES.outboundSend,
  QUEUES.officialInbound,
  QUEUES.mediaDownload,
  QUEUES.contactImport,
  QUEUES.campaignStart,
  QUEUES.campaignDispatch,
  QUEUES.flowInbound,
  QUEUES.flowStart,
  QUEUES.webhookDeliver,
];

/**
 * - stately: at most one queued and one active job per singletonKey (the campaign id)
 * - key_strict_fifo: jobs with the same singletonKey (the conversation id) run one at a time, in
 *   order, so a chat's messages never race through a flow. Their handlers never throw: a failed
 *   job would hold back that chat's later messages.
 */
export type QueuePolicy = "stately" | "key_strict_fifo";

export const QUEUE_POLICIES: Partial<Record<string, QueuePolicy>> = {
  [QUEUES.campaignDispatch]: "stately",
  [QUEUES.flowInbound]: "key_strict_fifo",
};

/** MySQL only: commands to the worker that owns the QR sessions (PostgreSQL uses NOTIFY) */
export const MYSQL_QUEUES = {
  workerCommand: "worker.command", // WorkerCommand
} as const;

export interface SendOptions {
  singletonKey?: string;
  startAfter?: number | Date | string; // seconds from now, or a date
  retryLimit?: number;
  retryDelay?: number; // seconds
  retryBackoff?: boolean;
}

/** What the web app needs from the queue: sending jobs (pg-boss, or the MySQL queue) */
export interface QueueProducer {
  send(name: string, data: object, options?: SendOptions): Promise<string | null>;
}

export interface QueueJob<T> {
  id: string;
  name: string;
  data: T;
  retryCount: number;
}

export interface WorkOptions {
  batchSize?: number;
  localConcurrency?: number;
  includeMetadata?: boolean;
  pollingIntervalSeconds?: number;
  notifyPollingIntervalSeconds?: number;
}

export type JobHandler<T> = (jobs: QueueJob<T>[]) => Promise<unknown>;

/** The worker side, implemented by pg-boss (PostgreSQL) and MysqlQueue (src/server/mysql-queue.ts) */
export interface JobQueue extends QueueProducer {
  start(): Promise<unknown>;
  work<T>(name: string, options: WorkOptions, handler: JobHandler<T>): Promise<string>;
  work<T>(name: string, handler: JobHandler<T>): Promise<string>;
  schedule(name: string, cron: string): Promise<unknown>;
  unschedule(name: string): Promise<unknown>;
  stop(options?: { graceful?: boolean; timeout?: number }): Promise<unknown>;
}

declare global {
  var __wacrmBoss: Promise<QueueProducer> | undefined;
}

/**
 * Producer side for the web app: sends jobs only. Maintenance, schema migration and cron
 * scheduling run in the worker so the web process stays light. PostgreSQL: pg-boss. MySQL: rows
 * in wacrm_job that the worker polls (see src/server/mysql-queue.ts).
 */
export function getQueue(): Promise<QueueProducer> {
  if (isMysql()) {
    globalThis.__wacrmBoss ??= Promise.resolve(new MysqlQueue({ policies: QUEUE_POLICIES }));
    return globalThis.__wacrmBoss;
  }
  globalThis.__wacrmBoss ??= (async () => {
    const boss = new PgBoss({
      connectionString: process.env.DATABASE_URL!,
      supervise: false,
      schedule: false,
      migrate: false,
      max: 3,
    });
    boss.on("error", (err) => console.error("[queue] pg-boss error:", err));
    await boss.start();
    return boss;
  })();
  return globalThis.__wacrmBoss;
}

export async function enqueue(queue: string, data: object, options: { singletonKey?: string; startAfter?: number | Date; retryLimit?: number; retryDelay?: number } = {}) {
  const boss = await getQueue();
  return boss.send(queue, data, { retryLimit: 3, retryDelay: 10, retryBackoff: true, ...options });
}
