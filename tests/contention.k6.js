import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const base = __ENV.BASE_URL || "http://localhost:3000";
const seat = __ENV.SEAT || "H12";
const event = base + "/api/events/afterhours";
const contenders = 1000;
const granted = new Counter("holds_granted");
const conflicts = new Counter("hold_conflicts");
export const options = {
  scenarios: {
    same_seat: {
      executor: "per-vu-iterations",
      vus: contenders,
      iterations: 1,
      maxDuration: "80s",
    },
  },
  thresholds: {
    holds_granted: ["count==1"],
    hold_conflicts: [`count==${contenders - 1}`],
    checks: ["rate==1"],
    "http_req_duration{phase:contention}": ["p(95)<5000"],
  },
};

export function setup() {
  const seats = http.get(event + "/seats").json();
  if (!seats.some((item) => item.id === seat && item.status === "available"))
    throw new Error("Select an available load-test seat.");
  return { start: Date.now() + 25000 };
}

export default function ({ start }) {
  const session = http.get(base + "/api/session");
  const joined = http.post(event + "/queue", "{}", {
    headers: { "Content-Type": "application/json" },
  });
  const ready =
    check(session, {
      "session created": (response) => response.status === 200,
    }) &&
    check(joined, { "queue joined": (response) => response.status === 200 });
  if (!ready) return;
  let admitted = false;
  while (Date.now() < start) {
    const state = http.get(event + "/queue");
    if (state.status === 200 && state.json("admitted")) {
      admitted = true;
      break;
    }
    sleep(0.65);
  }
  if (!check(admitted, { "admitted before contention": (value) => value }))
    return;
  if (start > Date.now()) sleep((start - Date.now()) / 1000);
  const key = "12222222-2222-4222-8222-" + String(__VU).padStart(12, "0");
  const result = http.post(event + "/seats/" + seat + "/hold", "{}", {
    tags: { phase: "contention" },
    responseCallback: http.expectedStatuses(201, 409),
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
  });
  granted.add(result.status === 201 ? 1 : 0);
  conflicts.add(result.status === 409 ? 1 : 0);
  if (
    check(result, {
      "accepted or seat conflict": (response) =>
        response.status === 201 || response.status === 409,
    }) &&
    result.status === 201
  ) {
    // Leave the winning hold in place until the run ends.
    const booking = result.json();
    const order = http.post(
      base + "/api/bookings/" + booking.id + "/checkout",
      "{}",
      { headers: { "Content-Type": "application/json" } },
    );
    const paid = http.post(
      base + "/api/bookings/" + booking.id + "/simulate",
      '{"success":true}',
      { headers: { "Content-Type": "application/json" } },
    );
    check(order, {
      "winner started checkout": (response) => response.status === 200,
    });
    check(paid, {
      "winner confirmed seat": (response) =>
        response.status === 200 && response.json("status") === "applied",
    });
  }
}
