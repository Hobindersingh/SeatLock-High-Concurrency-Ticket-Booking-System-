import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { config } from "./config.js";
import { one, pool, tx } from "./db.js";
import { HttpError, recordCapture } from "./booking.js";

const paymentId = z
  .string()
  .regex(/^pay_[A-Za-z0-9_]+$/)
  .max(100);
const orderId = z
  .string()
  .regex(/^order_[A-Za-z0-9_]+$/)
  .max(100);
const refundId = z
  .string()
  .regex(/^rfnd_[A-Za-z0-9_]+$/)
  .max(100);
export function verifyHmac(secret, payload, signature) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature))
    return false;
  return timingSafeEqual(
    createHmac("sha256", secret).update(payload).digest(),
    Buffer.from(signature, "hex"),
  );
}

async function razorpay(path, data, idempotencyKey) {
  const headers = {
    Authorization:
      "Basic " +
      Buffer.from(`${config.razorpayKey}:${config.razorpaySecret}`).toString(
        "base64",
      ),
  };
  if (data) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["X-Refund-Idempotency"] = idempotencyKey;
  try {
    const response = await fetch("https://api.razorpay.com/v1" + path, {
      method: data ? "POST" : "GET",
      headers,
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new Error(`Razorpay returned HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    console.error("Payment provider request:", error.message);
    throw new HttpError(
      502,
      "Payment provider is temporarily unavailable. Try again.",
    );
  }
}

export async function checkout(id, customer) {
  const booking = await one(
    pool,
    `SELECT *,expires_at>clock_timestamp() AS valid FROM bookings
    WHERE id=$1 AND customer=$2`,
    [id, customer],
  );
  if (!booking) throw new HttpError(404, "Booking not found.");
  if (booking.status !== "held" || !booking.valid)
    throw new HttpError(409, "This hold has ended.");
  if (booking.payment_mode && booking.payment_mode !== config.paymentMode) {
    throw new HttpError(
      409,
      "This checkout uses a different payment mode. Release the hold to start again.",
    );
  }
  let order = booking.order_id;
  if (!order) {
    const claim = randomUUID();
    if (
      !(await one(
        pool,
        `UPDATE bookings SET checkout_claim=$2,payment_mode=$3,checkout_claim_until=clock_timestamp()+interval '20 seconds'
      WHERE id=$1 AND status='held' AND expires_at>clock_timestamp() AND order_id IS NULL
      AND (payment_mode IS NULL OR payment_mode=$3)
      AND (checkout_claim_until IS NULL OR checkout_claim_until<=clock_timestamp()) RETURNING id`,
        [id, claim, config.paymentMode],
      ))
    ) {
      const existing = await one(
        pool,
        `SELECT order_id FROM bookings WHERE id=$1 AND status='held'
        AND expires_at>clock_timestamp() AND payment_mode=$2`,
        [id, config.paymentMode],
      );
      if (!existing?.order_id)
        throw new HttpError(
          409,
          "Checkout is starting or the hold has ended. Refresh and try again.",
        );
      order = existing.order_id;
    } else {
      try {
        if (config.paymentMode === "simulator")
          order = "order_demo_" + id.replaceAll("-", "");
        else {
          const created = await razorpay("/orders", {
            amount: booking.amount,
            currency: "INR",
            receipt: id,
            notes: { booking_id: id },
          });
          order = orderId.parse(created.id);
        }
        const saved = await one(
          pool,
          `UPDATE bookings SET order_id=COALESCE(order_id,$3)
          WHERE id=$1 AND checkout_claim=$2 RETURNING order_id,status,expires_at>clock_timestamp() AS valid`,
          [id, claim, order],
        );
        if (!saved?.valid || saved.status !== "held")
          throw new HttpError(409, "This hold has ended.");
        order = saved.order_id;
      } finally {
        await pool.query(
          "UPDATE bookings SET checkout_claim=NULL,checkout_claim_until=NULL WHERE id=$1 AND checkout_claim=$2",
          [id, claim],
        );
      }
    }
  }
  return {
    mode: config.paymentMode,
    key: config.razorpayKey,
    order,
    amount: booking.amount,
    currency: "INR",
  };
}

export async function simulate(id, customer, success) {
  if (config.paymentMode !== "simulator")
    throw new HttpError(404, "Route unavailable.");
  const booking = await one(
    pool,
    "SELECT * FROM bookings WHERE id=$1 AND customer=$2",
    [id, customer],
  );
  if (!booking) throw new HttpError(404, "Booking not found.");
  if (!booking.order_id || booking.payment_mode !== "simulator")
    throw new HttpError(409, "Start simulator checkout first.");
  if (!success) return { status: "failed" };
  return recordCapture({
    id: "pay_demo_" + id.replaceAll("-", ""),
    orderId: booking.order_id,
    amount: booking.amount,
    currency: "INR",
    status: "captured",
    mode: "simulator",
  });
}

async function applyProviderPayment(payment, recoverOrder = false) {
  const order = orderId.parse(payment.order_id);
  let bookingId;
  if (
    recoverOrder &&
    !(await one(pool, "SELECT 1 FROM bookings WHERE order_id=$1", [order]))
  ) {
    const providerOrder = await razorpay("/orders/" + order);
    const parsed = z.uuid().safeParse(providerOrder.notes?.booking_id);
    if (parsed.success) bookingId = parsed.data;
  }
  return recordCapture({
    id: paymentId.parse(payment.id),
    orderId: order,
    bookingId,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    mode: "razorpay",
  });
}

export async function verifyCheckout(id, customer, input) {
  if (config.paymentMode !== "razorpay")
    throw new HttpError(404, "Route unavailable.");
  const body = z
    .object({
      razorpay_payment_id: paymentId,
      razorpay_order_id: orderId,
      razorpay_signature: z.string(),
    })
    .parse(input);
  const booking = await one(
    pool,
    "SELECT order_id FROM bookings WHERE id=$1 AND customer=$2 AND payment_mode='razorpay'",
    [id, customer],
  );
  if (
    !booking?.order_id ||
    booking.order_id !== body.razorpay_order_id ||
    !verifyHmac(
      config.razorpaySecret,
      booking.order_id + "|" + body.razorpay_payment_id,
      body.razorpay_signature,
    )
  ) {
    throw new HttpError(400, "Payment signature could not be verified.");
  }
  const payment = await razorpay("/payments/" + body.razorpay_payment_id);
  if (
    payment.id !== body.razorpay_payment_id ||
    payment.order_id !== booking.order_id
  )
    throw new HttpError(422, "Payment order does not match.");
  return applyProviderPayment(payment);
}

export async function webhook(raw, signature) {
  if (config.paymentMode !== "razorpay")
    throw new HttpError(404, "Route unavailable.");
  if (
    !Buffer.isBuffer(raw) ||
    !verifyHmac(config.webhookSecret, raw, signature)
  ) {
    throw new HttpError(401, "Invalid webhook signature.");
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid webhook JSON.");
  }
  if (payload.event === "payment.captured")
    await applyProviderPayment(payload.payload?.payment?.entity ?? {}, true);
}

export async function processRefunds() {
  const refunds = await tx(async (db) => {
    const { rows } = await db.query(
      `UPDATE captures SET attempts=attempts+1,
      next_attempt=clock_timestamp()+interval '90 seconds' WHERE id IN (
      SELECT c.id FROM captures c JOIN bookings b ON b.id=c.booking
        WHERE c.disposition IN ('refund_pending','refund_submitted') AND b.payment_mode=$1
        AND c.next_attempt<=clock_timestamp() ORDER BY c.next_attempt LIMIT 4 FOR UPDATE OF c SKIP LOCKED)
      RETURNING *`,
      [config.paymentMode],
    );
    return rows;
  });
  await Promise.all(
    refunds.map(async (refund) => {
      try {
        let result;
        if (config.paymentMode === "simulator")
          result = { id: "rfnd_demo_" + refund.id, status: "processed" };
        else if (refund.refund_id)
          result = await razorpay(
            "/refunds/" + refundId.parse(refund.refund_id),
          );
        else
          result = await razorpay(
            "/payments/" + paymentId.parse(refund.id) + "/refund",
            { amount: refund.amount, speed: "normal" },
            "seatlock_refund_" + refund.id,
          );
        const state =
          { processed: "refunded", failed: "refund_failed" }[result.status] ??
          "refund_submitted";
        await pool.query(
          `UPDATE captures SET disposition=$2,refund_id=$3,
        next_attempt=clock_timestamp()+interval '30 seconds',last_error=NULL WHERE id=$1 AND attempts=$4`,
          [refund.id, state, refundId.parse(result.id), refund.attempts],
        );
      } catch (error) {
        await pool.query(
          `UPDATE captures SET last_error=$2,
        next_attempt=clock_timestamp()+$3::int*interval '1 second' WHERE id=$1 AND attempts=$4`,
          [
            refund.id,
            error.message,
            Math.min(900, 2 ** Math.min(refund.attempts, 10)),
            refund.attempts,
          ],
        );
      }
    }),
  );
}
