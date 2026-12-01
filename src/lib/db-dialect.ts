import { isMysql } from "./db-provider";

/**
 * The few Prisma filters that are written differently on MySQL. The app is typed against the
 * PostgreSQL client; these helpers return the MySQL form at runtime when DATABASE_URL is mysql://.
 */

/**
 * Case-insensitive text filter: `{ contains: q, ...insensitive() }`. PostgreSQL needs
 * mode: "insensitive"; MySQL's collation (utf8mb4_unicode_ci) already ignores case and Prisma
 * rejects `mode` there.
 */
export function insensitive(): { mode?: "insensitive" } {
  return isMysql() ? {} : { mode: "insensitive" };
}

/** "The list contains this value" for String[] columns, which are JSON arrays on MySQL */
export function listHas(value: string): { has: string } {
  return (isMysql() ? { array_contains: [value] } : { has: value }) as unknown as { has: string };
}

/** Path to a top-level key of a Json column: ["key"] on PostgreSQL, '$."key"' on MySQL */
export function jsonPath(key: string): string[] {
  return (isMysql() ? `$.${JSON.stringify(key)}` : [key]) as unknown as string[];
}
