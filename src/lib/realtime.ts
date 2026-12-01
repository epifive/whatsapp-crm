import crypto from "node:crypto";
import { db } from "./db";
import { isMysql } from "./db-provider";

/**
 * Realtime events to browsers. Any process (web app or worker) publishes through Postgres
 * NOTIFY; the web server LISTENs and forwards to Socket.IO rooms. No Redis needed.
 * On MySQL (no NOTIFY) an event goes straight to this process's sockets and into the
 * wacrm_realtime table, which the web server polls for events from other processes.
 *
 * Payloads must stay small (Postgres limit ~8 KB): send ids, let the client refetch details.
 */
export const REALTIME_CHANNEL = "wacrm_realtime";

export type RealtimeRoom = `org:${string}` | `user:${string}`;

export interface RealtimeMessage {
  room: string;
  event: string;
  data: Record<string, unknown>;
}

// MySQL: rows older than this are deleted (pollers read them within a second or two)
export const REALTIME_KEEP_MS = 5 * 60_000;

declare global {
  var __wacrmRealtime: { origin: string; local?: (msg: RealtimeMessage) => void; prunedAt: number } | undefined;
}

/** This process on MySQL: its id in wacrm_realtime and, in the web server, its Socket.IO emitter */
export function realtimeProcess() {
  return (globalThis.__wacrmRealtime ??= { origin: crypto.randomUUID(), prunedAt: 0 });
}

export async function publish(room: RealtimeRoom, event: string, data: Record<string, unknown> = {}): Promise<void> {
  const payload = JSON.stringify({ room, event, data });
  if (Buffer.byteLength(payload) > 7500) throw new Error(`Realtime payload too large for ${event}`);
  if (isMysql()) return publishMysql(payload, { room, event, data });
  await db.$executeRaw`SELECT pg_notify(${REALTIME_CHANNEL}, ${payload})`;
}

async function publishMysql(payload: string, msg: RealtimeMessage) {
  const proc = realtimeProcess();
  proc.local?.(msg);
  const now = new Date();
  await db.$executeRaw`INSERT INTO wacrm_realtime (origin, payload, created_at) VALUES (${proc.origin}, ${payload}, ${now})`;
  if (now.getTime() - proc.prunedAt > 60_000) {
    proc.prunedAt = now.getTime();
    await db.$executeRaw`DELETE FROM wacrm_realtime WHERE created_at < ${new Date(now.getTime() - REALTIME_KEEP_MS)}`;
  }
}
