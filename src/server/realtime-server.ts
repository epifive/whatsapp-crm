import type { Server as HttpServer } from "node:http";
import { Client } from "pg";
import { Server } from "socket.io";
import { db } from "@/lib/db";
import { isMysql } from "@/lib/db-provider";
import { REALTIME_CHANNEL, realtimeProcess } from "@/lib/realtime";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/token";

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/**
 * Socket.IO on the app's HTTP server. Sockets authenticate with the session cookie and join
 * `user:<id>` plus `org:<id>` for every organization the user belongs to.
 */
export async function attachRealtime(httpServer: HttpServer) {
  const io = new Server(httpServer, {
    path: "/socket.io",
    // Leave other upgrade requests (Next.js dev HMR) alone
    destroyUpgrade: false,
    serveClient: false,
  });

  io.use(async (socket, next) => {
    const payload = verifySessionToken(readCookie(socket.handshake.headers.cookie, SESSION_COOKIE));
    if (!payload) return next(new Error("unauthorized"));
    const user = await db.user.findUnique({ where: { id: payload.sub }, select: { id: true, sessionVersion: true, emailVerifiedAt: true } });
    if (!user || user.sessionVersion !== payload.sv || !user.emailVerifiedAt) return next(new Error("unauthorized"));
    const [memberships, profile] = await Promise.all([
      db.membership.findMany({ where: { userId: user.id }, select: { orgId: true } }),
      db.user.findUnique({ where: { id: user.id }, select: { name: true } }),
    ]);
    socket.data.userId = user.id;
    socket.data.name = profile?.name ?? "";
    socket.data.orgIds = memberships.map((m) => m.orgId);
    next();
  });

  io.on("connection", (socket) => {
    socket.join(`user:${socket.data.userId}`);
    for (const orgId of socket.data.orgIds as string[]) socket.join(`org:${orgId}`);

    // Collision indicator: who is viewing / typing in a conversation. Relayed only to the
    // conversation's own workspace, after checking the sender belongs to it.
    socket.on("conversation.presence", async (msg: unknown) => {
      const { conversationId, state } = (msg ?? {}) as { conversationId?: unknown; state?: unknown };
      if (typeof conversationId !== "string" || !["viewing", "typing", "left"].includes(state as string)) return;
      const conversation = await db.conversation.findUnique({ where: { id: conversationId }, select: { orgId: true } }).catch(() => null);
      if (!conversation || !(socket.data.orgIds as string[]).includes(conversation.orgId)) return;
      socket.to(`org:${conversation.orgId}`).emit("conversation.presence", {
        conversationId,
        state,
        userId: socket.data.userId,
        name: socket.data.name,
      });
    });
  });

  if (isMysql()) {
    relayFromMysql(io);
    return io;
  }

  // Forward NOTIFY events from any process to the right room; reconnect if Postgres drops
  const listen = async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    client.on("error", (err) => {
      console.error("[realtime] listener error, reconnecting in 5s:", err.message);
      setTimeout(() => void listen(), 5000);
    });
    client.on("notification", (msg) => {
      if (msg.channel !== REALTIME_CHANNEL || !msg.payload) return;
      try {
        const { room, event, data } = JSON.parse(msg.payload);
        if (typeof room === "string" && typeof event === "string") io.to(room).emit(event, data);
      } catch {
        // ignore malformed payloads
      }
    });
    await client.connect();
    await client.query(`LISTEN ${REALTIME_CHANNEL}`);
  };
  await listen();

  return io;
}

/**
 * MySQL has no LISTEN/NOTIFY: events published in this process go to its sockets directly, and
 * events from other processes (the worker, other web processes) are read from wacrm_realtime
 * every REALTIME_POLL_MS (default 1000) while at least one browser is connected.
 */
function relayFromMysql(io: Server) {
  const proc = realtimeProcess();
  proc.local = ({ room, event, data }) => io.to(room).emit(event, data);
  let lastId: bigint | null = null;
  let busy = false;
  const timer = setInterval(async () => {
    // Nobody listening: skip, and start from the newest event when someone connects
    if (busy || io.engine.clientsCount === 0) {
      if (!busy) lastId = null;
      return;
    }
    busy = true;
    try {
      if (lastId === null) {
        const [row] = await db.$queryRaw<{ id: bigint | number | null }[]>`SELECT MAX(id) AS id FROM wacrm_realtime`;
        lastId = BigInt(row?.id ?? 0);
        return;
      }
      const rows = await db.$queryRaw<{ id: bigint | number; origin: string; payload: string }[]>`
        SELECT id, origin, payload FROM wacrm_realtime WHERE id > ${lastId} ORDER BY id LIMIT 500`;
      for (const row of rows) {
        lastId = BigInt(row.id);
        if (row.origin === proc.origin) continue;
        try {
          const { room, event, data } = JSON.parse(row.payload);
          if (typeof room === "string" && typeof event === "string") io.to(room).emit(event, data);
        } catch {
          // ignore malformed payloads
        }
      }
    } catch (err) {
      console.error("[realtime] polling MySQL failed:", err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  }, Math.max(250, Number(process.env.REALTIME_POLL_MS) || 1000));
  timer.unref();
}
