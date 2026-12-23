import pg from "pg";
import { readFile } from "node:fs/promises";

export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://seatlock:seatlock@127.0.0.1:5432/seatlock",
  max: Number(process.env.PG_POOL_SIZE ?? 24),
  connectionTimeoutMillis: 5000,
  statement_timeout: 7000,
});
pool.on("error", (error) =>
  console.error("PostgreSQL idle connection:", error.message),
);

export async function tx(work) {
  const connection = await pool.connect();
  let discard = false;
  try {
    await connection.query("BEGIN");
    const result = await work(connection);
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await connection.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    connection.release(discard);
  }
}

export async function one(client, sql, params = []) {
  return (await client.query(sql, params)).rows[0];
}

export async function initialize() {
  const schema = await readFile(
    new URL("./schema.sql", import.meta.url),
    "utf8",
  );
  await tx(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(609902)");
    await db.query(schema);
    await db.query(`INSERT INTO events VALUES ('afterhours','Afterhours Live','The Foundry · Mumbai',
      (date_trunc('day',clock_timestamp() AT TIME ZONE 'Asia/Kolkata') + interval '30 days 19 hours 30 minutes')
        AT TIME ZONE 'Asia/Kolkata')
      ON CONFLICT DO NOTHING`);
    await db.query(`INSERT INTO seats
      SELECT 'afterhours',chr(65+r)||n,chr(65+r),n,
        CASE WHEN r<2 THEN 'Front row' WHEN r<5 THEN 'Floor' ELSE 'Gallery' END,
        CASE WHEN r<2 THEN 249900 WHEN r<5 THEN 179900 ELSE 129900 END
      FROM generate_series(0,7) r CROSS JOIN generate_series(1,12) n
      ON CONFLICT DO NOTHING`);
  });
}
