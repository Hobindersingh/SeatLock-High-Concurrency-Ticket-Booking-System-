import { config } from "./config.js";
import { one, pool, tx } from "./db.js";
import { HttpError } from "./booking.js";

export async function joinQueue(event, customer) {
  const exists = await one(pool, "SELECT id FROM events WHERE id=$1", [event]);
  if (!exists) throw new HttpError(404, "Event not found.");
  // Refresh a stale entry at the back of the queue in one atomic statement.
  // Repeated joins during an active lease preserve its deadline and position.
  await pool.query(
    `INSERT INTO admission(event_id,customer) VALUES($1,$2)
     ON CONFLICT(event_id,customer) DO UPDATE
       SET sequence=DEFAULT, admitted_until=NULL, last_seen=clock_timestamp()
     WHERE admission.admitted_until<=statement_timestamp()
       OR (admission.admitted_until IS NULL AND
           admission.last_seen<statement_timestamp()-interval '2 minutes')`,
    [event, customer],
  );
}

export async function queueState(event, customer) {
  // A single round trip serves both the heartbeat and the queue position.
  return one(
    pool,
    `WITH heartbeat AS (
      UPDATE admission SET last_seen=statement_timestamp() WHERE event_id=$1 AND customer=$2
      AND admitted_until IS NULL AND last_seen<statement_timestamp()-interval '10 seconds'
      AND last_seen>=statement_timestamp()-interval '2 minutes'
    )
    SELECT a.admitted_until, a.admitted_until>statement_timestamp() AS admitted,
    CASE WHEN a.admitted_until IS NULL THEN (SELECT count(*)::int FROM admission q
      WHERE q.event_id=a.event_id AND q.admitted_until IS NULL AND q.sequence<=a.sequence
        AND q.last_seen>=statement_timestamp()-interval '2 minutes')
    END AS position FROM admission a WHERE a.event_id=$1 AND a.customer=$2
    AND (a.admitted_until>clock_timestamp() OR (a.admitted_until IS NULL
      AND a.last_seen>=clock_timestamp()-interval '2 minutes'))`,
    [event, customer],
  );
}

export async function admitCustomers() {
  await tx(async (db) => {
    const lock = await one(
      db,
      "SELECT pg_try_advisory_xact_lock(609903) AS acquired",
    );
    if (!lock.acquired) return;
    await db.query(`DELETE FROM admission WHERE admitted_until<=statement_timestamp()
      OR (admitted_until IS NULL AND last_seen<statement_timestamp()-interval '2 minutes')`);
    const { rows: events } = await db.query("SELECT id FROM events");
    for (const { id } of events) {
      await db.query(
        `UPDATE admission SET admitted_until=clock_timestamp()+$3::int*interval '1 second'
        WHERE sequence IN (SELECT sequence FROM admission WHERE event_id=$1 AND admitted_until IS NULL
          ORDER BY sequence LIMIT (SELECT greatest($2-count(*)::int,0) FROM admission
            WHERE event_id=$1 AND admitted_until>clock_timestamp()))`,
        [id, config.queueCapacity, config.admissionSeconds],
      );
    }
  });
}
