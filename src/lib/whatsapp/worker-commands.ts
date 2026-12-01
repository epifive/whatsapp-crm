import { db } from "@/lib/db";
import { isMysql } from "@/lib/db-provider";
import { enqueue, MYSQL_QUEUES } from "@/server/queue";

/**
 * Commands from the web app to the worker that owns the QR (Baileys) connections, over Postgres
 * NOTIFY so they act immediately (on MySQL: a job only that worker takes). The worker also
 * reconciles on start-up, so a command sent while it was down isn't lost: account status in the
 * database is the source of truth.
 */
export const WORKER_CHANNEL = "wacrm_worker";

export type WorkerCommand = { action: "qr.start" | "qr.stop" | "qr.logout"; accountId: string };

export async function sendWorkerCommand(cmd: WorkerCommand): Promise<void> {
  if (isMysql()) {
    await enqueue(MYSQL_QUEUES.workerCommand, cmd, { retryLimit: 0 });
    return;
  }
  await db.$executeRaw`SELECT pg_notify(${WORKER_CHANNEL}, ${JSON.stringify(cmd)})`;
}
