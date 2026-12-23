import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { randomUUID, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { WebSocket } from "ws";

const source = process.env.TEST_DATABASE_URL;
const schema = "test_" + randomUUID().replaceAll("-", "");
const children = [];
const queueSchema = schema + "_queue";
const razorpaySchema = schema + "_razorpay";
const adminKey = "seatlock-test-dashboard-key";
const basePort = Number(process.env.TEST_PORT ?? 23170);
const event = "/events/afterhours";
let db;
let sharedUrl;

async function eventually(read, predicate = Boolean, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await pause(75);
  } while (Date.now() < end);
  assert.fail("Condition did not become true before timeout.");
}

async function startServer(index, overrides = {}) {
  const port = basePort + index;
  const child = spawn(process.execPath, ["server/index.js"], {
    env: {
      ...process.env,
      DATABASE_URL: sharedUrl,
      PORT: String(port),
      PUBLIC_ORIGIN: "http://localhost:" + port,
      SESSION_SECRET: "test-only-seatlock-session-secret",
      ADMIN_KEY: adminKey,
      QUEUE_CAPACITY: "1200",
      HOLD_SECONDS: "3",
      OFFER_SECONDS: "3",
      ADMISSION_SECONDS: "30",
      WORKER_MS: "150",
      PAYMENT_MODE: "simulator",
      REDIS_URL: process.env.TEST_REDIS_URL ?? "",
      RABBITMQ_URL: process.env.TEST_RABBITMQ_URL ?? "",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  try {
    await eventually(async () => {
      if (child.exitCode !== null) throw new Error(logs);
      return fetch("http://127.0.0.1:" + port + "/api/health")
        .then((r) => r.ok)
        .catch(() => false);
    });
  } catch (error) {
    throw new Error(logs, { cause: error });
  }
  return port;
}

before(async () => {
  assert.ok(
    source,
    "Set TEST_DATABASE_URL to a PostgreSQL database where you can create a temporary test schema.",
  );
  const database = new URL(source);
  db = new pg.Pool({ connectionString: source });
  await db.query("CREATE SCHEMA " + schema);
  database.searchParams.set("options", "-c search_path=" + schema);
  sharedUrl = database.href;

  await startServer(0);
  await startServer(1);
});
after(async () => {
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode) return;
      const closed = once(child, "exit");
      child.kill();
      await closed;
    }),
  );
  if (db) {
    await db.query(
      "DROP SCHEMA IF EXISTS " +
        schema +
        ", " +
        queueSchema +
        ", " +
        razorpaySchema +
        " CASCADE",
    );
    await db.end();
  }
});

async function request(
  path,
  { method = "GET", cookie, body, headers = {}, replica = 0 } = {},
) {
  const response = await fetch(
    "http://127.0.0.1:" + (basePort + replica) + "/api" + path,
    {
      method,
      headers: {
        ...headers,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const format = response.headers.get("content-type") ?? "";
  const data = format.includes("application/json")
    ? await response.json()
    : await response.text();
  return {
    status: response.status,
    data,
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}
const write = (path, cookie, body = {}, replica = 0) =>
  request(path, { method: "POST", cookie, body, replica });
async function guest(replica = 0) {
  const result = await request("/session", { replica });
  assert.equal(result.status, 200);
  return result.cookie;
}
async function admit(cookie, replica = 0) {
  assert.equal(
    (await write(event + "/queue", cookie, {}, replica)).status,
    200,
  );
  await eventually(
    () => request(event + "/queue", { cookie, replica }),
    (result) => result.data.admitted,
  );
}
const hold = (seat, cookie, key = randomUUID(), replica = 0) =>
  request(event + "/seats/" + seat + "/hold", {
    method: "POST",
    cookie,
    headers: { "Idempotency-Key": key },
    replica,
  });
const checkout = (id, cookie, replica = 0) =>
  write("/bookings/" + id + "/checkout", cookie, {}, replica);
const pay = (id, cookie, success = true, replica = 0) =>
  write("/bookings/" + id + "/simulate", cookie, { success }, replica);
const cancel = (id, cookie) => write("/bookings/" + id + "/cancel", cookie);
const account = (cookie) => request("/me", { cookie });
const findSeat = async (id, replica = 0) =>
  (await request(event + "/seats", { replica })).data.find(
    (seat) => seat.id === id,
  );
const sq = (sql, params = []) =>
  db.query(sql.replaceAll("TEST_SCHEMA", schema), params);

test(
  "1,000 guests race over two replica endpoints; one hold and one ticket",
  { timeout: 45000 },
  async () => {
    const guests = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const batch = await Promise.all(
        Array.from({ length: 100 }, (_, index) => guest(index % 2)),
      );
      await Promise.all(
        batch.map(async (cookie, index) => {
          const joined = await write(event + "/queue", cookie, {}, index % 2);
          assert.equal(joined.status, 200);
        }),
      );
      guests.push(...batch);
    }
    await eventually(
      () =>
        sq(
          "SELECT count(*)::int AS count FROM TEST_SCHEMA.admission WHERE admitted_until>clock_timestamp()",
        ),
      (result) => result.rows[0].count === 1000,
    );
    const start = performance.now();
    const results = await Promise.all(
      guests.map((cookie, index) =>
        hold("H1", cookie, randomUUID(), index % 2).then((result) => ({
          ...result,
          cookie,
          elapsed: performance.now() - start,
        })),
      ),
    );
    const elapsed = results
      .map((result) => result.elapsed)
      .sort((a, b) => a - b);
    assert.equal(results.filter((result) => result.status === 409).length, 999);
    const winners = results.filter((result) => result.status === 201);
    assert.equal(winners.length, 1);
    const winner = winners[0];
    assert.equal(
      (await checkout(winner.data.id, winner.cookie, 1)).status,
      200,
    );
    const captures = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        pay(winner.data.id, winner.cookie, true, index % 2),
      ),
    );
    assert.ok(
      captures.every(
        (result) => result.status === 200 && result.data.status === "applied",
      ),
    );
    const { rows } =
      await sq(`SELECT (SELECT count(*)::int FROM TEST_SCHEMA.bookings WHERE seat_id='H1' AND status='confirmed') AS bookings,
    (SELECT count(*)::int FROM TEST_SCHEMA.captures) AS captures`);
    assert.deepEqual(rows[0], { bookings: 1, captures: 1 });
    console.log(
      `Same-seat API run: p50=${elapsed[499].toFixed(0)}ms p95=${elapsed[949].toFixed(0)}ms max=${elapsed[999].toFixed(0)}ms`,
    );
  },
);

test("idempotent hold and payment failure preserve a retryable hold; private QR invalidates on cancel", async () => {
  const customer = await guest();
  const stranger = await guest();
  await admit(customer);
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      hold("B1", customer, key, index % 2),
    ),
  );
  const id = results[0].data.id;
  assert.ok(
    results.every((result) => result.status === 201 && result.data.id === id),
  );
  assert.equal((await hold("B2", customer, key)).status, 409);
  assert.equal((await checkout(id, stranger)).status, 404);
  const order = await checkout(id, customer);
  assert.ok(order.data.order);
  assert.equal((await checkout(id, customer, 1)).data.order, order.data.order);
  assert.equal((await pay(id, customer, false)).data.status, "failed");
  assert.equal((await account(customer)).data.bookings[0].status, "held");
  assert.equal((await pay(id, customer)).data.status, "applied");
  const booking = (await account(customer)).data.bookings[0];
  assert.equal((await request("/tickets/" + booking.ticket)).status, 200);
  assert.match(
    (await request("/bookings/" + id + "/qr", { cookie: customer })).data,
    /<svg/,
  );
  assert.equal(
    (await request("/bookings/" + id + "/qr", { cookie: stranger })).status,
    404,
  );
  assert.equal((await cancel(id, stranger)).status, 404);
  assert.equal((await cancel(id, customer)).data.status, "cancelled");
  assert.equal((await cancel(id, customer)).data.status, "cancelled");
  assert.equal((await request("/tickets/" + booking.ticket)).status, 404);
  assert.equal((await findSeat("B1")).status, "available");
  await eventually(
    () => account(customer),
    (r) => r.data.bookings[0].refund === "refunded",
  );
});

test("expiry offers a seat in FIFO order, leave removes an entry, and late capture refunds", async () => {
  const customers = await Promise.all(Array.from({ length: 4 }, () => guest()));
  await Promise.all(customers.map((cookie) => admit(cookie)));
  const [owner, first, leaving, last] = customers;
  const id = (await hold("A2", owner)).data.id;
  assert.equal((await checkout(id, owner)).status, 200);
  for (const cookie of [first, leaving, last])
    assert.equal(
      (await write(event + "/seats/A2/waitlist", cookie)).status,
      204,
    );
  assert.equal((await write(event + "/seats/A2/waitlist", first)).status, 204);
  assert.equal(
    (
      await request(event + "/seats/A2/waitlist", {
        method: "DELETE",
        cookie: leaving,
      })
    ).status,
    204,
  );
  const profile = await eventually(
    () => account(first),
    (r) => r.data.bookings.some((booking) => booking.status === "held"),
  );
  const offer = profile.data.bookings[0];
  assert.equal(offer.seat_id, "A2");
  assert.equal((await account(last)).data.bookings.length, 0);
  assert.equal((await hold("A2", last)).status, 409);
  const outcomes = await Promise.all([pay(id, owner), pay(id, owner, true, 1)]);
  assert.ok(
    outcomes.every((r) =>
      ["refund_pending", "refunded"].includes(r.data.status),
    ),
  );
  assert.equal((await cancel(offer.id, first)).data.status, "cancelled");
  const next = (await account(last)).data.bookings[0];
  assert.equal(next.status, "held");
  assert.equal((await account(leaving)).data.bookings.length, 0);
  assert.equal((await checkout(next.id, last)).status, 200);
  assert.equal((await pay(next.id, last)).data.status, "applied");
  await eventually(
    () => account(owner),
    (r) => r.data.bookings[0].refund === "refunded",
  );
});

test("concurrent payment capture and cancellation never leave a valid ticket", async () => {
  const customer = await guest();
  await admit(customer);
  const booking = (await hold("D3", customer)).data;
  assert.equal((await checkout(booking.id, customer)).status, 200);
  const [payment, cancellation] = await Promise.all([
    pay(booking.id, customer, true, 1),
    cancel(booking.id, customer),
  ]);
  assert.ok(["applied", "refund_pending"].includes(payment.data.status));
  assert.equal(cancellation.data.status, "cancelled");
  const latest = await eventually(
    () => account(customer),
    (r) => r.data.bookings[0].refund === "refunded",
  );
  assert.equal(latest.data.bookings[0].status, "cancelled");
  assert.equal(latest.data.bookings[0].ticket, null);
  assert.equal((await findSeat("D3")).status, "available");
});

test("waiting room capacity and FIFO use database leases", async () => {
  await db.query("CREATE SCHEMA " + queueSchema);
  const queueUrl = new URL(source);
  queueUrl.searchParams.set("options", "-c search_path=" + queueSchema);
  await startServer(2, {
    DATABASE_URL: queueUrl.href,
    QUEUE_CAPACITY: "1",
    ADMISSION_SECONDS: "2",
  });
  const [first, second] = await Promise.all([guest(2), guest(2)]);
  assert.equal((await write(event + "/queue", first, {}, 2)).status, 200);
  assert.equal((await write(event + "/queue", second, {}, 2)).status, 200);
  await eventually(
    () => request(event + "/queue", { cookie: first, replica: 2 }),
    (result) => result.data.admitted,
  );
  const queued = await request(event + "/queue", {
    cookie: second,
    replica: 2,
  });
  assert.equal(queued.data.position, 1);
  assert.ok(!queued.data.admitted);
  assert.equal((await hold("A1", second, randomUUID(), 2)).status, 403);
  await eventually(
    () => request(event + "/queue", { cookie: second, replica: 2 }),
    (result) => result.data.admitted,
  );
  assert.equal((await hold("A1", first, randomUUID(), 2)).status, 403);
  assert.equal((await hold("A1", second, randomUUID(), 2)).status, 201);
});

test("WebSocket invalidation leads to committed state; dashboard and origin checks", async () => {
  const customer = await guest();
  await admit(customer);
  const ws = new WebSocket(
    "ws://127.0.0.1:" + (basePort + 1) + "/ws/afterhours",
  );
  const received = once(ws, "message", { signal: AbortSignal.timeout(7000) });
  try {
    assert.equal(JSON.parse((await received)[0].toString()).type, "ready");
    const notices = once(ws, "message", { signal: AbortSignal.timeout(7000) });
    const booking = (await hold("G12", customer)).data;
    assert.ok(booking.id);
    assert.equal(
      JSON.parse((await notices)[0].toString()).type,
      "seats_changed",
    );
    assert.equal((await findSeat("G12")).status, "held");
  } finally {
    ws.close();
  }
  assert.equal((await request("/admin")).status, 401);
  const admin = await request("/admin", {
    headers: { Authorization: "Bearer " + adminKey },
  });
  assert.equal(admin.status, 200);
  assert.equal(
    admin.data.inventory.find((row) => row.event_id === "afterhours").total,
    96,
  );
  assert.equal(
    (
      await request(event + "/queue", {
        method: "POST",
        body: {},
        cookie: customer,
        headers: { Origin: "https://example.org" },
      })
    ).status,
    403,
  );
  assert.equal((await hold("G11", undefined)).status, 401);
});

test("Razorpay mode rejects a tampered raw-body signature and disables simulator", async () => {
  const secret = "test-webhook-signature-secret";
  await db.query("CREATE SCHEMA " + razorpaySchema);
  const paymentUrl = new URL(source);
  paymentUrl.searchParams.set("options", "-c search_path=" + razorpaySchema);
  await startServer(3, {
    DATABASE_URL: paymentUrl.href,
    PAYMENT_MODE: "razorpay",
    RAZORPAY_KEY_ID: "rzp_test_placeholder",
    RAZORPAY_KEY_SECRET: "test-key-secret",
    RAZORPAY_WEBHOOK_SECRET: secret,
    NODE_OPTIONS: "--import ./tests/razorpay-fixture.js",
  });
  const body = { event: "payment.failed", payload: {} };
  const signature = createHmac("sha256", secret)
    .update(JSON.stringify(body))
    .digest("hex");
  const options = {
    method: "POST",
    replica: 3,
    headers: { "X-Razorpay-Signature": signature },
  };
  assert.equal(
    (await request("/webhooks/razorpay", { ...options, body })).status,
    204,
  );
  assert.equal(
    (
      await request("/webhooks/razorpay", {
        ...options,
        body: { ...body, other: true },
      })
    ).status,
    401,
  );
  assert.equal(
    (await request("/webhooks/razorpay", { ...options, body, headers: {} }))
      .status,
    401,
  );
  assert.equal((await pay(randomUUID(), await guest(3), true, 3)).status, 404);
});

test("Razorpay test contract handles authorisation, capture, duplicate webhooks and late refunds", async () => {
  const cookie = await guest(3);
  await admit(cookie, 3);
  const booking = (await hold("E8", cookie, randomUUID(), 3)).data;
  const payment = (await checkout(booking.id, cookie, 3)).data;
  assert.equal(payment.mode, "razorpay");
  assert.equal(payment.amount, 179900);
  const callback = (state, signature) => {
    const id = "pay_" + state + "_" + payment.order.slice(6);
    return write(
      "/bookings/" + booking.id + "/verify",
      cookie,
      {
        razorpay_order_id: payment.order,
        razorpay_payment_id: id,
        razorpay_signature:
          signature ??
          createHmac("sha256", "test-key-secret")
            .update(payment.order + "|" + id)
            .digest("hex"),
      },
      3,
    );
  };
  const deliver = (order, id, amount) => {
    const body = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id,
            order_id: order,
            amount,
            currency: "INR",
            status: "captured",
          },
        },
      },
    };
    const signature = createHmac("sha256", "test-webhook-signature-secret")
      .update(JSON.stringify(body))
      .digest("hex");
    return request("/webhooks/razorpay", {
      method: "POST",
      replica: 3,
      headers: { "X-Razorpay-Signature": signature },
      body,
    });
  };
  assert.equal((await callback("captured", "0".repeat(64))).status, 400);
  assert.equal((await callback("authorized")).data.status, "pending");
  assert.equal((await callback("mismatch")).status, 422);
  assert.equal((await callback("captured")).data.status, "applied");
  assert.equal(
    (
      await deliver(
        payment.order,
        "pay_captured_" + payment.order.slice(6),
        payment.amount,
      )
    ).status,
    204,
  );
  assert.equal(
    (await request("/me", { cookie, replica: 3 })).data.bookings[0].status,
    "confirmed",
  );

  const late = (await hold("E9", cookie, randomUUID(), 3)).data;
  const lateOrder = (await checkout(late.id, cookie, 3)).data;
  const conflicting = await deliver(
    lateOrder.order,
    "pay_captured_" + payment.order.slice(6),
    lateOrder.amount,
  );
  assert.equal(conflicting.status, 409);
  assert.equal((await findSeat("E9", 3)).status, "held");
  await eventually(
    () => findSeat("E9", 3),
    (seat) => seat.status === "available",
  );
  const lateId = "pay_captured_" + lateOrder.order.slice(6);
  assert.equal(
    (await deliver(lateOrder.order, lateId, lateOrder.amount)).status,
    204,
  );
  const refund = await eventually(
    () =>
      db.query(
        "SELECT disposition,refund_id FROM " +
          razorpaySchema +
          ".captures WHERE id=$1",
        [lateId],
      ),
    (result) => result.rows[0]?.disposition === "refunded",
  );
  assert.equal(refund.rows[0].refund_id, "rfnd_" + lateId);
  assert.equal((await findSeat("E9", 3)).status, "available");
});

test("rejoin before the next sweep goes behind existing guests", async () => {
  const client = await db.connect();
  try {
    await client.query("SELECT pg_advisory_lock(609903)");
    const first = await guest(2);
    const second = await guest(2);
    await write(event + "/queue", first, {}, 2);
    await write(event + "/queue", second, {}, 2);
    await client.query(
      "UPDATE " +
        queueSchema +
        ".admission SET admitted_until=now()-interval '1 second' WHERE customer=$1",
      [first.split("=")[1].split(".")[0]],
    );
    const rejoined = await write(event + "/queue", first, {}, 2);
    assert.equal(rejoined.data.position, 2);
    assert.equal(
      (await write(event + "/queue", second, {}, 2)).data.position,
      1,
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock(609903)");
    client.release();
  }
});

test("expired hold replay and release agree even before the expiry worker runs", async () => {
  const cookie = await guest();
  await admit(cookie);
  const key = randomUUID();
  const booking = (await hold("F9", cookie, key)).data;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT * FROM " + schema + ".seats WHERE id='F9' FOR UPDATE",
    );
    await sq(
      "UPDATE TEST_SCHEMA.bookings SET expires_at=now()-interval '1 second' WHERE id=$1",
      [booking.id],
    );
    assert.equal((await hold("F9", cookie, key, 1)).data.status, "expired");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  assert.equal((await cancel(booking.id, cookie)).data.status, "expired");
});

test("simultaneous retries keep each guest's booking and admission separate", async () => {
  const [owner, admitted, outsider] = await Promise.all([
    guest(),
    guest(),
    guest(),
  ]);
  await Promise.all([admit(owner), admit(admitted)]);
  const key = randomUUID();
  const original = await hold("G4", owner, key);
  assert.equal(original.status, 201);
  const attempts = await Promise.all(
    Array.from({ length: 60 }, (_, index) =>
      hold("G4", [owner, admitted, outsider][index % 3], key),
    ),
  );
  for (const [index, result] of attempts.entries()) {
    assert.equal(result.status, [201, 409, 403][index % 3]);
    if (index % 3 === 0) assert.equal(result.data.id, original.data.id);
    else assert.equal(result.data.id, undefined);
  }
});
