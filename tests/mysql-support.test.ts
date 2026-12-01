import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseProvider, mysqlPoolConfig, providerFromUrl } from "@/lib/db-provider";
import { insensitive, jsonPath, listHas } from "@/lib/db-dialect";
import { createPrismaClient } from "@/lib/db";
import { compileSegment } from "@/lib/crm/segments";
import { databaseUrl } from "@/lib/installer";
import { LONG_CONTENT, MIGRATIONS, SOURCE, TARGET, toMysqlSchema } from "../scripts/mysql-schema";

const MYSQL_URL = "mysql://app:s3cret%40x@db.example.com:3307/wa_crm";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("database provider switch", () => {
  it("defaults to PostgreSQL and follows the URL scheme", () => {
    expect(databaseProvider({})).toBe("postgresql");
    expect(databaseProvider({ DATABASE_URL: "postgresql://u:p@h/db" })).toBe("postgresql");
    expect(databaseProvider({ DATABASE_URL: "postgres://u:p@h/db" })).toBe("postgresql");
    expect(databaseProvider({ DATABASE_URL: MYSQL_URL })).toBe("mysql");
    expect(databaseProvider({ DATABASE_URL: "mariadb://u:p@h/db" })).toBe("mysql");
    expect(providerFromUrl("file:./dev.db")).toBeNull();
  });

  it("honours DATABASE_PROVIDER and refuses a URL of the other kind", () => {
    expect(databaseProvider({ DATABASE_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL })).toBe("mysql");
    expect(databaseProvider({ DATABASE_PROVIDER: "MariaDB" })).toBe("mysql");
    expect(databaseProvider({ DATABASE_PROVIDER: "postgresql", DATABASE_URL: "postgresql://u:p@h/db" })).toBe("postgresql");
    expect(() => databaseProvider({ DATABASE_PROVIDER: "mysql", DATABASE_URL: "postgresql://u:p@h/db" })).toThrow(/Make them match/);
    expect(() => databaseProvider({ DATABASE_PROVIDER: "oracle" })).toThrow(/isn't supported/);
  });

  it("turns a mysql:// URL into MariaDB driver settings", () => {
    const config = mysqlPoolConfig(`${MYSQL_URL}?connectionLimit=3&connection_limit=2&minimumIdle=1&socket=/tmp/mysql.sock&sslaccept=strict`);
    expect(config).toMatchObject({ host: "db.example.com", port: 3307, user: "app", password: "s3cret@x", database: "wa_crm", connectionLimit: 2, minimumIdle: 1, socketPath: "/tmp/mysql.sock", ssl: { rejectUnauthorized: true } });
    expect(config.initSql).toEqual(expect.arrayContaining([expect.stringContaining("STRICT_TRANS_TABLES"), expect.stringContaining("time_zone")]));
    expect(mysqlPoolConfig("mysql://u:p@localhost/db")).toMatchObject({ port: 3306, connectionLimit: 5, allowPublicKeyRetrieval: true });
    expect(mysqlPoolConfig("mysql://u:p@db.example.com/db")).not.toHaveProperty("allowPublicKeyRetrieval");
    expect(mysqlPoolConfig(`${MYSQL_URL}?connectionLimit=3`, { pool: false })).not.toHaveProperty("connectionLimit");
  });

  it("creates the client for the URL's database", () => {
    // Nothing connects until the first query
    const pg = createPrismaClient("postgresql://u:p@127.0.0.1:1/none");
    const mysql = createPrismaClient("mysql://u:p@127.0.0.1:1/none");
    expect((pg as unknown as { _activeProvider: string })._activeProvider).toBe("postgresql");
    expect((mysql as unknown as { _activeProvider: string })._activeProvider).toBe("mysql");
    expect(typeof mysql.contact.findMany).toBe("function");
  });

  it("builds MySQL connection URLs in the installer", () => {
    expect(databaseUrl({ provider: "mysql", host: "localhost", database: "cpuser_crm", user: "cpuser_app", password: "p@ss:w/rd#1" })).toBe("mysql://cpuser_app:p%40ss%3Aw%2Frd%231@localhost:3306/cpuser_crm");
    expect(databaseUrl({ provider: "mysql", host: "db", port: 3307, database: "d", user: "u", password: "p", ssl: true })).toBe("mysql://u:p@db:3307/d?sslaccept=strict");
    expect(databaseUrl({ host: "db", database: "d", user: "u", password: "p" })).toBe("postgresql://u:p@db:5432/d");
  });
});

describe("MySQL dialect helpers", () => {
  it("adds mode: insensitive on PostgreSQL only", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@h/db");
    expect({ contains: "ana", ...insensitive() }).toEqual({ contains: "ana", mode: "insensitive" });
    expect(listHas("message.received")).toEqual({ has: "message.received" });
    expect(jsonPath("vip")).toEqual(["vip"]);

    vi.stubEnv("DATABASE_URL", MYSQL_URL);
    expect({ contains: "ana", ...insensitive() }).toEqual({ contains: "ana" });
    expect(listHas("message.received")).toEqual({ array_contains: ["message.received"] });
    expect(jsonPath("vip")).toBe('$."vip"');
    expect(jsonPath('a"b')).toBe('$."a\\"b"');
  });

  it("compiles segments for MySQL", () => {
    vi.stubEnv("DATABASE_URL", MYSQL_URL);
    const where = compileSegment(
      {
        match: "all",
        conditions: [
          { type: "attr", attr: "name", op: "contains", value: "Ana" },
          { type: "field", key: "city", op: "eq", value: "Pune" },
        ],
      },
      [{ key: "city", label: "City", type: "TEXT", options: [] }],
    );
    expect(where).toEqual({ AND: [{ name: { contains: "Ana" } }, { fields: { path: '$."city"', equals: "Pune" } }] });
  });
});

describe("MySQL schema generator", () => {
  const source = fs.readFileSync(SOURCE, "utf8");
  const mysql = toMysqlSchema(source);

  /** model → field → declaration line */
  function fields(schema: string) {
    const out = new Map<string, Map<string, string>>();
    let model: string | null = null;
    for (const line of schema.split("\n")) {
      const start = /^model (\w+) \{/.exec(line);
      if (start) out.set((model = start[1]!), new Map());
      else if (/^\}/.test(line)) model = null;
      else if (model) {
        const m = /^\s+(\w+)\s+([A-Za-z]\w*(\[\]|\?)?)/.exec(line);
        if (m && !line.trim().startsWith("//")) out.get(model)!.set(m[1]!, line);
      }
    }
    return out;
  }

  it("is checked in and up to date with prisma/schema.prisma", () => {
    expect(fs.readFileSync(TARGET, "utf8").replace(/\r\n/g, "\n")).toBe(mysql);
    expect(mysql).toContain('provider = "mysql"');
    expect(mysql).toContain('output   = "../../src/generated/prisma-mysql"');
  });

  it("never leaves a long-content String as VARCHAR(191)", () => {
    const pg = fs.existsSync(SOURCE) ? fields(source) : new Map();
    const my = fields(mysql);
    for (const [id, kind] of Object.entries(LONG_CONTENT)) {
      const [model, field] = id.split(".") as [string, string];
      expect(pg.get(model)?.has(field), `${id} exists in prisma/schema.prisma`).toBe(true);
      expect(my.get(model)!.get(field), id).toContain(`@db.${kind}`);
    }
    // Every other String is TEXT too unless MySQL needs VARCHAR (ids, keys, indexes, defaults)
    for (const [model, map] of my) {
      if (model.startsWith("Wacrm")) continue;
      for (const [name, line] of map) {
        if (!/^\s+\w+\s+String\??(\s|$)/.test(line) || /@db\.(Text|LongText)/.test(line)) continue;
        const keyed = /@id|@unique|@default\(/.test(line) || new RegExp(`@@(id|unique|index)\\(\\[[^\\]]*\\b${name}\\b`).test(mysql.slice(mysql.indexOf(`model ${model} {`))) || new RegExp(`fields: \\[[^\\]]*\\b${name}\\b`).test([...map.values()].join("\n"));
        expect(keyed, `${model}.${name} is VARCHAR(191) but isn't a key`).toBe(true);
      }
    }
  });

  it("stores String[] as a JSON array and adds the MySQL-only tables", () => {
    const my = fields(mysql);
    for (const id of ["CustomField.options", "Flow.keywords", "Flow.accountIds", "WebhookEndpoint.events", "Coupon.planIds"]) {
      const [model, field] = id.split(".") as [string, string];
      expect(my.get(model)!.get(field), id).toMatch(/\bJson\s+@default\("\[\]"\)/);
    }
    expect(mysql).not.toMatch(/String\[\]/);
    for (const table of ["wacrm_job", "wacrm_realtime", "wacrm_sequence"]) expect(mysql).toContain(`@@map("${table}")`);
  });

  it("refuses long content in a key and PostgreSQL-only types", () => {
    const keyed = `generator client {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\n}\ndatasource db {\n  provider = "postgresql"\n}\nmodel Message {\n  id   String @id\n  body String @unique\n}\n`;
    expect(() => toMysqlSchema(keyed)).toThrow(/Message.body is in LONG_CONTENT/);
    expect(() => toMysqlSchema(keyed.replace("body String @unique", "body String\n  ref  String @db.Uuid"))).toThrow(/@db.Uuid has no MySQL mapping/);
  });

  it("has a MySQL migration without VARCHAR long-content columns", () => {
    const dirs = fs.readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d));
    expect(dirs.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(MIGRATIONS, "migration_lock.toml"), "utf8")).toContain('provider = "mysql"');
    const sql = dirs.map((d) => fs.readFileSync(path.join(MIGRATIONS, d, "migration.sql"), "utf8")).join("\n");
    for (const id of Object.keys(LONG_CONTENT)) {
      const [model, field] = id.split(".") as [string, string];
      const table = new RegExp(`CREATE TABLE \`${model}\` \\(([\\s\\S]*?)\\n\\)`).exec(sql)?.[1] ?? "";
      expect(table, `${model} table`).not.toBe("");
      expect(new RegExp(`\`${field}\` (TEXT|LONGTEXT)`).test(table), `${id} column`).toBe(true);
    }
  });
});
