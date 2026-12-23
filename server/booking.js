import { randomUUID } from "node:crypto";
import { one, pool, tx } from "./db.js";
import { config } from "./config.js";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function publicBooking(booking) {
  if (!booking) return null;
  const { id, event_id, seat_id, status, expires_at, amount } = booking;
  return { id, event_id, seat_id, status, expires_at, amount };
}

const changed = (db, event) =>
  config.rabbitUrl
    ? db.query("INSERT INTO outbox(event_id) VALUES ($1)", [event])
    : db.query("SELECT pg_notify('seatlock_seats', $1)", [event]);
const lockSeat = (db, event, id) =>
  one(db, "SELECT * FROM seats WHERE event_id=$1 AND id=$2 FOR UPDATE", [
    event,
    id,
  ]);

async function createHold(db, seat, customer, key, duration) {
  return one(
    db,
    `INSERT INTO bookings(id,event_id,seat_id,customer,status,expires_at,amount,request_key)
    VALUES($1,$2,$3,$4,'held',clock_timestamp()+$5::int*interval '1 second',$6,$7) RETURNING *`,
    [randomUUID(), seat.event_id, seat.id, customer, duration, seat.price, key],
  );
}

async function offerNext(db, seat) {
  const next = await one(
    db,
    `SELECT * FROM seat_waitlist
    WHERE event_id=$1 AND seat_id=$2 AND state='waiting' ORDER BY sequence LIMIT 1`,
    [seat.event_id, seat.id],
  );
  if (!next) return;
  const offer = await createHold(
    db,
    seat,
    next.customer,
    randomUUID(),
    config.offerSeconds,
  );
  await db.query(
    "UPDATE seat_waitlist SET state='offered',offer=$2 WHERE sequence=$1",
    [next.sequence, offer.id],
  );
}

async function expireSeat(db, seat) {
  const expired = await one(
    db,
    `UPDATE bookings SET status='expired' WHERE event_id=$1 AND seat_id=$2
    AND status='held' AND expires_at<=clock_timestamp() RETURNING id`,
    [seat.event_id, seat.id],
  );
  if (expired) {
    await offerNext(db, seat);
    await changed(db, seat.event_id);
  }
}

async function requireAdmission(db, event, customer) {
  const permit = await one(
    db,
    `SELECT 1 FROM admission WHERE event_id=$1 AND customer=$2
    AND admitted_until>clock_timestamp()`,
    [event, customer],
  );
  if (!permit)
    throw new HttpError(
      403,
      "Enter the virtual waiting room to reserve a seat.",
    );
}

// Batch simultaneous reads for one seat. Each caller gets only its own
// idempotency and admission result. The locked write path rechecks both.
const pendingReads = new Map();

function readRequest(event, seat, customer, key) {
  const resource = event + ":" + seat;
  let batch = pendingReads.get(resource);
  if (!batch) {
    batch = { customers: [], keys: [] };
    pendingReads.set(resource, batch);
    batch.result = new Promise((resolve) => setImmediate(resolve)).then(
      async () => {
        if (pendingReads.get(resource) === batch) pendingReads.delete(resource);
        const { rows } = await pool.query(
          `SELECT b.id,b.event_id,b.seat_id,b.amount,b.expires_at,
          CASE WHEN b.status='held' AND b.expires_at<=statement_timestamp()
            THEN 'expired' ELSE b.status END AS status,
          EXISTS (SELECT 1 FROM bookings WHERE event_id=$3 AND seat_id=$4
            AND status IN ('held','confirmed')
            AND (status='confirmed' OR expires_at>statement_timestamp())) AS busy,
          a.admitted_until>statement_timestamp() AS admitted
         FROM unnest($1::uuid[], $2::uuid[]) WITH ORDINALITY AS r(customer,request_key,position)
         LEFT JOIN bookings b ON b.customer=r.customer AND b.request_key=r.request_key
         LEFT JOIN admission a ON a.customer=r.customer AND a.event_id=$3
         ORDER BY r.position`,
          [batch.customers, batch.keys, event, seat],
        );
        return rows;
      },
    );
  }
  const index = batch.customers.length;
  batch.customers.push(customer);
  batch.keys.push(key);
  if (batch.keys.length === 256) pendingReads.delete(resource);
  return batch.result.then((rows) => rows[index]);
}

export async function checkRequest(event, seat, customer, key) {
  const row = await readRequest(event, seat, customer, key);
  if (row.id) {
    if (row.event_id !== event || row.seat_id !== seat)
      throw new HttpError(409, "Request key already used.");
    return row;
  }
  if (!row.admitted)
    throw new HttpError(
      403,
      "Enter the virtual waiting room to reserve a seat.",
    );
  if (row.busy)
    throw new HttpError(409, "This seat is already held or booked.");
  return null;
}

function findRequest(db, customer, key) {
  return one(
    db,
    `SELECT id,event_id,seat_id,expires_at,amount,
    CASE WHEN status='held' AND expires_at<=clock_timestamp() THEN 'expired' ELSE status END AS status
    FROM bookings WHERE customer=$1 AND request_key=$2`,
    [customer, key],
  );
}

export async function hold(event, id, customer, key) {
  return tx(async (db) => {
    // Serialize retries of the same request even when the seat in the retry differs.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      customer + key,
    ]);
    const existing = await findRequest(db, customer, key);
    if (existing) {
      if (existing.event_id !== event || existing.seat_id !== id)
        throw new HttpError(409, "Request key already used.");
      return existing;
    }
    await requireAdmission(db, event, customer);
    const seat = await lockSeat(db, event, id);
    if (!seat) throw new HttpError(404, "Seat not found.");
    await expireSeat(db, seat);
    const active = await one(
      db,
      `SELECT 1 FROM bookings WHERE event_id=$1 AND seat_id=$2
      AND status IN ('held','confirmed')`,
      [event, id],
    );
    if (active) return null;
    const booking = await createHold(
      db,
      seat,
      customer,
      key,
      config.holdSeconds,
    );
    await changed(db, event);
    return booking;
  });
}

export async function joinSeatWaitlist(event, id, customer) {
  return tx(async (db) => {
    await requireAdmission(db, event, customer);
    const seat = await lockSeat(db, event, id);
    if (!seat) throw new HttpError(404, "Seat not found.");
    await expireSeat(db, seat);
    const active = await one(
      db,
      `SELECT customer FROM bookings WHERE event_id=$1 AND seat_id=$2
      AND status IN ('held','confirmed')`,
      [event, id],
    );
    if (active?.customer === customer)
      throw new HttpError(409, "You already have this seat.");
    await db.query(
      `INSERT INTO seat_waitlist(event_id,seat_id,customer)
      VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
      [event, id, customer],
    );
    if (!active) {
      await offerNext(db, seat);
      await changed(db, event);
    }
  });
}

export async function leaveSeatWaitlist(event, id, customer) {
  return tx(async (db) => {
    if (!(await lockSeat(db, event, id)))
      throw new HttpError(404, "Seat not found.");
    await db.query(
      `UPDATE seat_waitlist SET state='left'
      WHERE event_id=$1 AND seat_id=$2 AND customer=$3 AND state='waiting'`,
      [event, id, customer],
    );
  });
}

export async function cancel(id, customer) {
  return tx(async (db) => {
    const booking = await one(
      db,
      "SELECT * FROM bookings WHERE id=$1 AND customer=$2",
      [id, customer],
    );
    if (!booking) throw new HttpError(404, "Booking not found.");
    const seat = await lockSeat(db, booking.event_id, booking.seat_id);
    await expireSeat(db, seat);
    const cancelled = await one(
      db,
      `UPDATE bookings SET status='cancelled'
      WHERE id=$1 AND status IN ('held','confirmed') RETURNING *`,
      [id],
    );
    if (!cancelled) return one(db, "SELECT * FROM bookings WHERE id=$1", [id]);
    if (cancelled.payment_id)
      await db.query(
        `UPDATE captures SET disposition='refund_pending',
      next_attempt=clock_timestamp() WHERE id=$1 AND disposition='applied'`,
        [cancelled.payment_id],
      );
    await offerNext(db, seat);
    await changed(db, booking.event_id);
    return cancelled;
  });
}

export async function recordCapture(payment) {
  if (payment.status !== "captured") return { status: "pending" };
  return tx(async (db) => {
    // Signed/fetched provider notes let an orphaned order be reconciled after a lost create response.
    let booking = await one(db, "SELECT * FROM bookings WHERE order_id=$1", [
      payment.orderId,
    ]);
    if (!booking && payment.bookingId) {
      booking = await one(db, "SELECT * FROM bookings WHERE id=$1", [
        payment.bookingId,
      ]);
    }
    if (!booking || booking.payment_mode !== payment.mode)
      throw new HttpError(404, "Payment order is unknown.");
    if (payment.currency !== "INR" || payment.amount !== booking.amount) {
      throw new HttpError(422, "Payment amount or currency does not match.");
    }
    const seat = await lockSeat(db, booking.event_id, booking.seat_id);
    const prior = await one(
      db,
      "SELECT booking,disposition FROM captures WHERE id=$1",
      [payment.id],
    );
    if (prior && prior.booking !== booking.id)
      throw new HttpError(409, "Payment already belongs to another booking.");
    if (prior) return { status: prior.disposition };
    await expireSeat(db, seat);
    const confirmed = await one(
      db,
      `UPDATE bookings SET status='confirmed',payment_id=$2,ticket=$3,
      order_id=COALESCE(order_id,$4) WHERE id=$1 AND status='held' AND expires_at>clock_timestamp()
      AND (order_id IS NULL OR order_id=$4) RETURNING id`,
      [booking.id, payment.id, randomUUID(), payment.orderId],
    );
    const status = confirmed ? "applied" : "refund_pending";
    await db.query(
      "INSERT INTO captures(id,booking,amount,disposition) VALUES($1,$2,$3,$4)",
      [payment.id, booking.id, payment.amount, status],
    );
    if (confirmed) await changed(db, booking.event_id);
    return { status };
  });
}

export async function sweepHolds() {
  return tx(async (db) => {
    const { rows } = await db.query(`SELECT s.* FROM bookings b JOIN seats s
      ON s.event_id=b.event_id AND s.id=b.seat_id WHERE b.status='held' AND b.expires_at<=clock_timestamp()
      ORDER BY b.expires_at LIMIT 40 FOR UPDATE OF s SKIP LOCKED`);
    for (const seat of rows) await expireSeat(db, seat);
    return rows.length;
  });
}

export async function seatMap(event) {
  const { rows } = await pool.query(
    `SELECT s.id,s.row_label,s.number,s.tier,s.price,
    COALESCE(b.status, 'available') AS status FROM seats s LEFT JOIN bookings b
    ON b.event_id=s.event_id AND b.seat_id=s.id AND (b.status='confirmed' OR
    (b.status='held' AND (b.expires_at>clock_timestamp() OR EXISTS (
      SELECT 1 FROM seat_waitlist w WHERE w.event_id=s.event_id AND w.seat_id=s.id AND w.state='waiting'))))
    WHERE s.event_id=$1 ORDER BY s.row_label,s.number`,
    [event],
  );
  return rows;
}
