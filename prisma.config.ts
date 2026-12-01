import "dotenv/config";
import { defineConfig } from "prisma/config";
import { databaseProvider } from "./src/lib/db-provider";

// PostgreSQL by default; a mysql:// DATABASE_URL (or DATABASE_PROVIDER=mysql) uses the MySQL schema
// and migrations generated from prisma/schema.prisma (npm run db:mysql)
const mysql = databaseProvider() === "mysql";

export default defineConfig({
  schema: mysql ? "prisma/mysql/schema.prisma" : "prisma/schema.prisma",
  migrations: {
    path: mysql ? "prisma/mysql/migrations" : "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    url: process.env["DATABASE_URL"],
    // Only for creating new MySQL migrations (npm run db:mysql -- --migration NAME)
    ...(process.env["SHADOW_DATABASE_URL"] ? { shadowDatabaseUrl: process.env["SHADOW_DATABASE_URL"] } : {}),
  },
});
