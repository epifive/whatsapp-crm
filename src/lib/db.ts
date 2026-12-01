import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaClient as MysqlPrismaClient } from "@/generated/prisma-mysql/client";
import { databaseProvider, mysqlPoolConfig } from "./db-provider";

declare global {
  var __prisma: { client: PrismaClient; url: string } | undefined;
}

/**
 * The one place that picks the database client: PostgreSQL (default) or MySQL / MariaDB for a
 * mysql:// DATABASE_URL (see src/lib/db-provider). The MySQL client is generated from
 * prisma/mysql/schema.prisma and has the same models; the app is typed against the PostgreSQL
 * client and src/lib/db-dialect covers the few filters written differently on MySQL.
 */
export function createPrismaClient(url: string): PrismaClient {
  if (databaseProvider({ DATABASE_URL: url, DATABASE_PROVIDER: process.env.DATABASE_PROVIDER }) === "mysql") {
    return new MysqlPrismaClient({ adapter: new PrismaMariaDb(mysqlPoolConfig(url)) }) as unknown as PrismaClient;
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}

function client(): PrismaClient {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("The database isn't configured yet. Open /install to set up the app.");
  // Created on first use (not at import), so the web installer can set DATABASE_URL first
  if (globalThis.__prisma?.url !== url) {
    void globalThis.__prisma?.client.$disconnect().catch(() => null);
    globalThis.__prisma = { client: createPrismaClient(url), url };
  }
  return globalThis.__prisma.client;
}

/**
 * Unscoped client. Platform-level code only (auth, admin, installer) — tenant data must go
 * through `orgDb(orgId)` from src/lib/tenancy so every query is limited to one organization.
 */
export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const c = client();
    const value = Reflect.get(c, prop, c);
    return typeof value === "function" ? value.bind(c) : value;
  },
});
