import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import QRCode from "qrcode";
import { z, ZodError } from "zod";
import { config } from "./config.js";
import { initialize, one, pool } from "./db.js";
import {
  cancel,
  hold,
  HttpError,
  joinSeatWaitlist,
  leaveSeatWaitlist,
  publicBooking,
  checkRequest,
  seatMap,
  sweepHolds,
} from "./booking.js";
import { admitCustomers, joinQueue, queueState } from "./queue.js";
import {
  checkout,
  processRefunds,
  simulate,
  verifyCheckout,
  verifyHmac,
  webhook,
} from "./payments.js";
import {
  attachRealtime,
  flushOutbox,
  startRedis,
  withSeatGate,
} from "./realtime.js";

const app = express();
const server = createServer(app);
const build = fileURLToPath(new URL("../dist/", import.meta.url));
const uuid = z.uuid();
const eventId = z.string().regex(/^[a-z0-9-]{1,30}$/);
const seatId = z.string().regex(/^[A-Z][0-9]{1,3}$/);
const publicOrigin = new URL(
  process.env.PUBLIC_ORIGIN ?? `http://localhost:${config.port}`,
).origin;
if (!/^https?:\/\//.test(publicOrigin))
  throw new Error("PUBLIC_ORIGIN must be HTTP or HTTPS");
const sessionName = "seatlock_session";
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
  });
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});

app.post(
  "/api/webhooks/razorpay",
  express.raw({ type: "application/json", limit: "128kb" }),
  async (req, res) => {
    await webhook(req.body, req.get("x-razorpay-signature"));
    res.sendStatus(204);
  },
);
app.use("/api", express.json({ limit: "12kb" }), (req, res, next) => {
  if (!["GET", "HEAD"].includes(req.method) && req.get("origin")) {
    const origin = URL.parse(req.get("origin"));
    if (!origin || origin.host !== req.get("host"))
      return next(new HttpError(403, "Origin not allowed."));
  }
  next();
});

function session(req) {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(sessionName + "="));
  const [id, signature] = (cookie?.slice(sessionName.length + 1) ?? "").split(
    ".",
  );
  if (
    uuid.safeParse(id).success &&
    verifyHmac(config.sessionSecret, id, signature)
  )
    return id;
}

function customer(req) {
  const id = session(req);
  if (!id) throw new HttpError(401, "Start a guest session first.");
  return id;
}

app.get("/api/health", async (req, res) => {
  await pool.query("SELECT 1");
  res.json({ status: "ok" });
});
app.get("/api/session", (req, res) => {
  if (!session(req)) {
    const id = randomUUID();
    const signature = createHmac("sha256", config.sessionSecret)
      .update(id)
      .digest("hex");
    res.cookie(sessionName, id + "." + signature, {
      httpOnly: true,
      sameSite: "lax",
      secure: config.secureCookies,
      maxAge: 30 * 86400000,
      path: "/",
    });
  }
  res.json({ paymentMode: config.paymentMode });
});

app.get("/api/events", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM events ORDER BY starts_at");
  res.json(rows);
});
// Batch only callers arriving in the same event-loop turn, before the
// query starts. A read after a committed write always gets a fresh snapshot.
const mapBatches = new Map();
app.get("/api/events/:event/seats", async (req, res) => {
  const event = eventId.parse(req.params.event);
  if (!mapBatches.has(event)) {
    const result = new Promise((resolve) => setImmediate(resolve)).then(() => {
      mapBatches.delete(event);
      return seatMap(event);
    });
    mapBatches.set(event, result);
  }
  res.json(await mapBatches.get(event));
});
app.post("/api/events/:event/queue", async (req, res) => {
  const event = eventId.parse(req.params.event);
  const id = customer(req);
  await joinQueue(event, id);
  res.json((await queueState(event, id)) ?? {});
});
app.get("/api/events/:event/queue", async (req, res) => {
  res.json(
    (await queueState(eventId.parse(req.params.event), customer(req))) ?? {},
  );
});

app.post("/api/events/:event/seats/:seat/hold", async (req, res) => {
  const event = eventId.parse(req.params.event);
  const seat = seatId.parse(req.params.seat);
  const id = customer(req);
  const key = uuid.parse(req.get("idempotency-key"));
  const existing = await checkRequest(event, seat, id, key);
  const booking =
    existing ??
    (await withSeatGate(event, seat, id, key, () =>
      hold(event, seat, id, key),
    ));
  if (!booking)
    throw new HttpError(409, "This seat is already held or booked.");
  res.status(201).json(publicBooking(booking));
});

app.post("/api/events/:event/seats/:seat/waitlist", async (req, res) => {
  await joinSeatWaitlist(
    eventId.parse(req.params.event),
    seatId.parse(req.params.seat),
    customer(req),
  );
  res.sendStatus(204);
});
app.delete("/api/events/:event/seats/:seat/waitlist", async (req, res) => {
  await leaveSeatWaitlist(
    eventId.parse(req.params.event),
    seatId.parse(req.params.seat),
    customer(req),
  );
  res.sendStatus(204);
});

app.get("/api/me", async (req, res) => {
  const id = customer(req);
  const [bookings, waitlist] = await Promise.all([
    pool.query(
      `SELECT b.id,b.event_id,b.seat_id,b.amount,b.expires_at,
      CASE WHEN b.status='held' AND b.expires_at<=clock_timestamp() THEN 'expired' ELSE b.status END AS status,
      CASE WHEN b.status='confirmed' THEN b.ticket END AS ticket,
      (SELECT c.disposition FROM captures c WHERE c.booking=b.id AND c.disposition<>'applied'
        ORDER BY CASE c.disposition WHEN 'refund_failed' THEN 0 WHEN 'refund_pending' THEN 1
          WHEN 'refund_submitted' THEN 2 ELSE 3 END LIMIT 1) AS refund
      FROM bookings b WHERE b.customer=$1 AND (b.status='confirmed'
      OR (b.status='held' AND b.expires_at>statement_timestamp())
      OR b.id IN (SELECT id FROM bookings WHERE customer=$1 ORDER BY created_at DESC LIMIT 100))
      ORDER BY b.created_at DESC`,
      [id],
    ),
    pool.query(
      `SELECT event_id,seat_id FROM seat_waitlist WHERE customer=$1 AND state='waiting'
      ORDER BY sequence DESC`,
      [id],
    ),
  ]);
  res.json({
    bookings: bookings.rows,
    waitlist: waitlist.rows,
    serverTime: Date.now(),
  });
});

app.post("/api/bookings/:id/checkout", async (req, res) => {
  res.json(await checkout(uuid.parse(req.params.id), customer(req)));
});
app.post("/api/bookings/:id/simulate", async (req, res) => {
  const { success } = z.object({ success: z.boolean() }).parse(req.body);
  res.json(await simulate(uuid.parse(req.params.id), customer(req), success));
});
app.post("/api/bookings/:id/verify", async (req, res) => {
  res.json(
    await verifyCheckout(uuid.parse(req.params.id), customer(req), req.body),
  );
});
app.post("/api/bookings/:id/cancel", async (req, res) => {
  res.json(
    publicBooking(await cancel(uuid.parse(req.params.id), customer(req))),
  );
});
app.get("/api/bookings/:id/qr", async (req, res) => {
  const booking = await one(
    pool,
    `SELECT ticket FROM bookings WHERE id=$1 AND customer=$2 AND status='confirmed'`,
    [uuid.parse(req.params.id), customer(req)],
  );
  if (!booking) throw new HttpError(404, "Active ticket not found.");
  res.type("svg").send(
    await QRCode.toString(publicOrigin + "/ticket/" + booking.ticket, {
      type: "svg",
      width: 200,
      margin: 2,
    }),
  );
});
app.get("/api/tickets/:ticket", async (req, res) => {
  const ticket = await one(
    pool,
    `SELECT b.seat_id,e.title,e.venue,e.starts_at FROM bookings b JOIN events e ON e.id=b.event_id
    WHERE b.ticket=$1 AND b.status='confirmed'`,
    [uuid.parse(req.params.ticket)],
  );
  if (!ticket) throw new HttpError(404, "Ticket is invalid or cancelled.");
  res.json(ticket);
});

function admin(req) {
  const supplied = Buffer.from(req.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + config.adminKey);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    throw new HttpError(401, "Invalid dashboard access key.");
}

app.get("/api/admin", async (req, res) => {
  admin(req);
  const [inventory, history, waitlist, queues, refunds] = await Promise.all([
    pool.query(`SELECT s.event_id,count(*)::int AS total,
      count(*) FILTER (WHERE b.status='confirmed')::int AS sold,
      count(*) FILTER (WHERE b.status='held' AND b.expires_at>clock_timestamp())::int AS held,
      COALESCE(sum(b.amount) FILTER (WHERE b.status='confirmed'),0)::int AS confirmed_value
      FROM seats s LEFT JOIN bookings b ON b.event_id=s.event_id AND b.seat_id=s.id AND b.status IN ('held','confirmed')
      GROUP BY s.event_id`),
    pool.query(
      `SELECT CASE WHEN status='held' AND expires_at<=statement_timestamp() THEN 'expired'
        ELSE status END AS status,count(*)::int AS count FROM bookings GROUP BY 1 ORDER BY 1`,
    ),
    one(
      pool,
      "SELECT count(*)::int AS count FROM seat_waitlist WHERE state='waiting'",
    ),
    one(
      pool,
      `SELECT count(*) FILTER (WHERE admitted_until IS NULL)::int AS waiting,
      count(*) FILTER (WHERE admitted_until>clock_timestamp())::int AS admitted FROM admission`,
    ),
    pool.query(`SELECT disposition,count(*)::int AS count,sum(amount)::bigint AS amount
      FROM captures WHERE disposition<>'applied' GROUP BY disposition ORDER BY disposition`),
  ]);
  res.json({
    inventory: inventory.rows,
    history: history.rows,
    waitlist: waitlist.count,
    queue: queues,
    refunds: refunds.rows,
  });
});

app.use("/api", (_req, _res, next) =>
  next(new HttpError(404, "Endpoint not found.")),
);
app.use(
  express.static(build, {
    immutable: true,
    maxAge: "1y",
    index: false,
    setHeaders: (res, path) => {
      if (path.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    },
  }),
);
app.get(["/", "/ticket/:ticket"], (_req, res) =>
  res.sendFile(build + "index.html", { maxAge: 0 }),
);
app.use((error, req, res, _next) => {
  if (error instanceof HttpError)
    return res.status(error.status).json({ error: error.message });
  if (error instanceof ZodError || error.type === "entity.parse.failed")
    return res.status(400).json({ error: "Invalid request." });
  if (error.type === "entity.too.large")
    return res.status(413).json({ error: "Request is too large." });
  if (error.status === 404)
    return res.status(404).json({ error: "Page not found." });
  console.error(req.method, req.path, error.message);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

function runWorker(name, job, interval) {
  let active;
  const tick = () => {
    if (!active)
      active = Promise.resolve()
        .then(job)
        .catch((error) => console.error(name, error.message))
        .finally(() => {
          active = undefined;
        });
  };
  const timer = setInterval(tick, interval);
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}

await initialize();
startRedis();
const closeRealtime = attachRealtime(server);
const workers = [
  runWorker("Admission worker", admitCustomers, config.workerMs),
  runWorker("Hold expiry worker", sweepHolds, config.workerMs),
  runWorker("Refund worker", processRefunds, config.workerMs),
  runWorker(
    "Outbox worker",
    flushOutbox,
    Math.max(150, Math.floor(config.workerMs / 2)),
  ),
];
server.listen(config.port, () =>
  console.log(`SeatLock listening on port ${config.port}`),
);
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const drained = new Promise((resolve) => server.close(resolve));
  await Promise.all(workers.map((stop) => stop()));
  await closeRealtime();
  await drained;
  await pool.end();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
