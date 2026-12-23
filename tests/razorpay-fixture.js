// Imported only by the API tests. Application requests still use real HTTP.
const fetchNormally = globalThis.fetch;
const orders = new Map();

globalThis.fetch = async (url, options) => {
  const address = new URL(
    typeof url === "string" ? url : (url.url ?? url.href),
  );
  if (address.origin !== "https://api.razorpay.com")
    return fetchNormally(url, options);
  const path = address.pathname.replace("/v1", "");
  const body = options?.body ? JSON.parse(options.body) : undefined;
  const reply = (data) => Response.json(data);
  if (!options?.headers?.Authorization?.startsWith("Basic "))
    return new Response(null, { status: 401 });
  if (path === "/orders" && options.method === "POST") {
    const id = "order_fixture_" + body.receipt.replaceAll("-", "");
    const order = {
      id,
      amount: body.amount,
      currency: body.currency,
      notes: body.notes,
    };
    orders.set(id, order);
    return reply(order);
  }
  const segments = path.split("/");
  if (segments[1] === "orders" && orders.has(segments[2]))
    return reply(orders.get(segments[2]));
  if (segments[1] === "payments") {
    const match = segments[2].match(
      /^pay_(captured|authorized|mismatch)_(.+)$/,
    );
    const order = match && orders.get("order_" + match[2]);
    if (!order) return new Response(null, { status: 404 });
    if (segments[3] === "refund" && options.method === "POST") {
      if (
        options.headers["X-Refund-Idempotency"] !==
          "seatlock_refund_" + segments[2] ||
        body.amount !== order.amount
      ) {
        return new Response(null, { status: 422 });
      }
      return reply({ id: "rfnd_" + segments[2], status: "processed" });
    }
    return reply({
      id: segments[2],
      order_id: order.id,
      status: match[1] === "authorized" ? "authorized" : "captured",
      amount: order.amount + (match[1] === "mismatch" ? 1 : 0),
      currency: order.currency,
    });
  }
  return new Response(null, { status: 404 });
};
