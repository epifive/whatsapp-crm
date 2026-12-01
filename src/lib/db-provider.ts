/**
 * Which database the app runs on: PostgreSQL (the default) or MySQL / MariaDB.
 *
 *   DATABASE_URL="postgresql://…"                        → PostgreSQL
 *   DATABASE_URL="mysql://…"  (or mariadb://…)           → MySQL / MariaDB
 *   DATABASE_PROVIDER=mysql | postgresql                  → optional; must match the URL
 *
 * Dependency-free (types only): prisma.config.ts, the web app and the worker all read it.
 */
import type { PoolConfig } from "mariadb";

export type DbProvider = "postgresql" | "mysql";

type Env = Record<string, string | undefined>;

const PROVIDER_NAMES: Record<string, DbProvider> = {
  postgresql: "postgresql",
  postgres: "postgresql",
  pg: "postgresql",
  mysql: "mysql",
  mariadb: "mysql",
};

/** Provider implied by a connection URL's scheme, or null when it has none we know */
export function providerFromUrl(url: string | undefined): DbProvider | null {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url?.trim() ?? "")?.[1]?.toLowerCase();
  if (!scheme) return null;
  if (scheme === "postgres" || scheme === "postgresql") return "postgresql";
  if (scheme === "mysql" || scheme === "mariadb") return "mysql";
  return null;
}

export function databaseProvider(env: Env = process.env): DbProvider {
  const named = env.DATABASE_PROVIDER?.trim().toLowerCase();
  const fromUrl = providerFromUrl(env.DATABASE_URL);
  if (named) {
    const provider = PROVIDER_NAMES[named];
    if (!provider) throw new Error(`DATABASE_PROVIDER="${env.DATABASE_PROVIDER}" isn't supported. Use "postgresql" or "mysql".`);
    if (fromUrl && fromUrl !== provider) {
      throw new Error(`DATABASE_PROVIDER is "${named}" but DATABASE_URL is a ${fromUrl === "mysql" ? "mysql://" : "postgresql://"} URL. Make them match.`);
    }
    return provider;
  }
  return fromUrl ?? "postgresql";
}

export const isMysql = (env: Env = process.env) => databaseProvider(env) === "mysql";

// Pool settings only (not valid for a single connection)
const POOL_ONLY = ["connectionLimit", "minimumIdle", "idleTimeout", "acquireTimeout", "minDelayValidation", "leakDetectionTimeout", "resetAfterUse", "noControlAfterUse"];

/** Session settings for every MySQL connection: UTC for NOW() and strict mode, so a too-long value errors instead of being cut */
export const MYSQL_INIT_SQL = [
  "SET time_zone = '+00:00'",
  "SET SESSION sql_mode = IF(FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) > 0, @@SESSION.sql_mode, CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES'))",
];

/**
 * mysql://user:password@host:3306/database?connectionLimit=5 → MariaDB driver settings (it talks to
 * MySQL 8 and MariaDB alike). Query parameters are passed to the driver (camelCase, e.g.
 * connectionLimit, minimumIdle, ssl); Prisma-style connection_limit and socket work too.
 */
export function mysqlPoolConfig(url: string, opts: { pool?: boolean } = {}): PoolConfig {
  const u = new URL(url.trim());
  const host = decodeURIComponent(u.hostname).replace(/^\[(.*)\]$/, "$1") || "localhost";
  const config: Record<string, unknown> = {
    host,
    port: u.port ? Number(u.port) : 3306,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")),
    // Shared hosts limit connections per user: keep the pool small unless the URL says otherwise
    connectionLimit: 5,
    initSql: MYSQL_INIT_SQL,
    // MySQL 8 password auth without TLS needs the server's public key; only sensible on this machine
    ...(["localhost", "127.0.0.1", "::1"].includes(host) ? { allowPublicKeyRetrieval: true } : {}),
  };
  for (const [key, raw] of u.searchParams) {
    const value = raw === "true" ? true : raw === "false" ? false : /^\d+$/.test(raw) ? Number(raw) : raw;
    if (key === "connection_limit") config.connectionLimit = value;
    else if (key === "socket") config.socketPath = value;
    else if (key === "sslaccept") config.ssl = { rejectUnauthorized: raw !== "accept_invalid_certs" };
    else config[key] = value;
  }
  if (opts.pool === false) for (const key of POOL_ONLY) delete config[key];
  return config as PoolConfig;
}
