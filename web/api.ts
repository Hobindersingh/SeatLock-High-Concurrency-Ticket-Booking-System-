export type EventInfo = {
  id: string;
  title: string;
  venue: string;
  starts_at: string;
};
export type Seat = {
  id: string;
  row_label: string;
  number: number;
  tier: string;
  price: number;
  status: "available" | "held" | "confirmed";
};
export type Booking = {
  id: string;
  event_id: string;
  seat_id: string;
  status: "held" | "confirmed" | "expired" | "cancelled";
  expires_at: string;
  amount: number;
  ticket?: string;
  refund?: string;
};
export type Account = {
  bookings: Booking[];
  waitlist: { event_id: string; seat_id: string }[];
  serverTime: number;
};
export type Queue = {
  admitted?: boolean;
  admitted_until?: string;
  position?: number;
};
export type Checkout = {
  mode: "simulator" | "razorpay";
  key?: string;
  order: string;
  amount: number;
  currency: string;
};
export type Dashboard = {
  inventory: {
    event_id: string;
    total: number;
    sold: number;
    held: number;
    confirmed_value: number;
  }[];
  history: { status: string; count: number }[];
  waitlist: number;
  queue: { waiting: number; admitted: number };
  refunds: { disposition: string; count: number; amount: string }[];
};

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch("/api" + path, {
    signal: AbortSignal.timeout(15000),
    ...options,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Request failed.");
  return data as T;
}
export const post = <T>(
  path: string,
  data?: unknown,
  headers?: Record<string, string>,
) =>
  api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(data ?? {}),
  });

const currencyFormat = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});
export const money = (amount: number) => currencyFormat.format(amount / 100);
const eventDateFormat = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  day: "numeric",
  month: "long",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Kolkata",
});
export const showDate = (date: string) =>
  eventDateFormat.format(new Date(date));

type RazorpayResult = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};
type RazorpayOptions = {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  handler: (result: RazorpayResult) => void;
  modal: { ondismiss: () => void };
};
type RazorpayInstance = {
  open: () => void;
  on: (event: string, callback: () => void) => void;
};
declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}
let razorpayScript: Promise<void> | undefined;

export async function openPayment(
  order: Checkout,
): Promise<RazorpayResult | null> {
  if (!window.Razorpay) {
    razorpayScript ??= new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.onload = () => resolve();
      script.onerror = () => {
        script.remove();
        razorpayScript = undefined;
        reject(new Error("Could not load Razorpay Checkout."));
      };
      document.head.append(script);
    });
    await razorpayScript;
  }
  const Razorpay = window.Razorpay;
  if (!Razorpay || !order.key)
    throw new Error("Razorpay Checkout is unavailable.");
  return new Promise((resolve) => {
    const widget = new Razorpay({
      key: order.key!,
      order_id: order.order,
      amount: order.amount,
      currency: order.currency,
      name: "SeatLock",
      handler: resolve,
      modal: { ondismiss: () => resolve(null) },
    });
    widget.open();
  });
}
