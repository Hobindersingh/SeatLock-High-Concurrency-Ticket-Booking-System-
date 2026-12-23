function integer(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`Invalid ${name}`);
  return value;
}

export const config = {
  port: integer("PORT", 3000, 1, 65535),
  holdSeconds: integer("HOLD_SECONDS", 300, 2, 3600),
  offerSeconds: integer("OFFER_SECONDS", 300, 2, 3600),
  admissionSeconds: integer("ADMISSION_SECONDS", 90, 2, 3600),
  queueCapacity: integer("QUEUE_CAPACITY", 64, 1, 5000),
  workerMs: integer("WORKER_MS", 1000, 100, 60000),
  redisUrl: process.env.REDIS_URL,
  rabbitUrl: process.env.RABBITMQ_URL,
  adminKey: process.env.ADMIN_KEY,
  secureCookies: process.env.SECURE_COOKIES === "true",
  paymentMode: process.env.PAYMENT_MODE ?? "simulator",
  razorpayKey: process.env.RAZORPAY_KEY_ID,
  razorpaySecret: process.env.RAZORPAY_KEY_SECRET,
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  sessionSecret: process.env.SESSION_SECRET,
};

if (!["simulator", "razorpay"].includes(config.paymentMode))
  throw new Error("Invalid PAYMENT_MODE");
if (!config.sessionSecret || config.sessionSecret.length < 24)
  throw new Error("Set SESSION_SECRET (24+ characters)");
if (!config.adminKey || config.adminKey.length < 16)
  throw new Error("Set ADMIN_KEY (16+ characters)");
if (
  config.paymentMode === "razorpay" &&
  (!config.razorpayKey?.startsWith("rzp_test_") ||
    !config.razorpaySecret ||
    !config.webhookSecret)
) {
  throw new Error(
    "Razorpay requires test-mode credentials and a webhook secret",
  );
}
