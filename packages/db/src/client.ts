import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

const here = dirname(fileURLToPath(import.meta.url));

export function createDb(databaseUrl: string) {
  const sql = postgres(databaseUrl, { max: 10 });
  const db = drizzle(sql, { schema });
  return { sql, db };
}

export async function migrate(sql: postgres.Sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  const dir = join(here, "../drizzle");
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const id = file.slice(0, -".sql".length);
    const rows = await sql<{ id: string }[]>`SELECT id FROM schema_migrations WHERE id = ${id}`;
    if (rows.length > 0) continue;
    await sql.unsafe(readFileSync(join(dir, file), "utf8"));
    await sql`INSERT INTO schema_migrations (id) VALUES (${id}) ON CONFLICT DO NOTHING`;
  }
}
