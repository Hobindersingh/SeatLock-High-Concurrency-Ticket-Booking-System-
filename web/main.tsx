import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, money, openPayment, post, showDate } from "./api";
import type {
  Account,
  Booking,
  Checkout,
  Dashboard,
  EventInfo,
  Queue,
  Seat,
} from "./api";
import "./style.css";

const emptyAccount: Account = { bookings: [], waitlist: [], serverTime: 0 };
const describe = (error: unknown) =>
  error instanceof Error ? error.message : "Please try again.";
const countdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const tierClass = (tier: string) =>
  tier === "Front row" ? "front" : tier === "Floor" ? "floor" : "gallery";

function Mark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
        <path
          d="M7 11V8a5 5 0 0 1 10 0v3M5 11h14v9H5z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path
          d="M12 14v3"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
function Brand() {
  return (
    <a className="brand" href="/" aria-label="SeatLock home">
      <Mark />
      SeatLock
    </a>
  );
}

function Verification({ token }: { token: string }) {
  const [ticket, setTicket] = useState<
    Omit<EventInfo, "id"> & { seat_id: string }
  >();
  const [error, setError] = useState("");
  useEffect(() => {
    api<typeof ticket>("/tickets/" + token)
      .then(setTicket)
      .catch((error) => setError(describe(error)));
  }, [token]);
  return (
    <main className="verify wrap">
      <Brand />
      <section className="panel verify-card">
        <h1>Ticket verification</h1>
        {error ? (
          <p role="alert" className="error">
            {error}
          </p>
        ) : ticket ? (
          <>
            <span className="valid">Valid ticket</span>
            <h2>
              {ticket.title} · {ticket.seat_id}
            </h2>
            <p>
              {showDate(ticket.starts_at)} IST · {ticket.venue}
            </p>
          </>
        ) : (
          <p>Checking ticket…</p>
        )}
      </section>
    </main>
  );
}

function Admin() {
  const [key, setKey] = useState("");
  const [dashboard, setDashboard] = useState<Dashboard>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function read() {
    setError("");
    setLoading(true);
    try {
      setDashboard(
        await api<Dashboard>("/admin", {
          headers: { Authorization: "Bearer " + key },
        }),
      );
    } catch (error) {
      setDashboard(undefined);
      setError(describe(error));
    } finally {
      setLoading(false);
    }
  }
  const inventory = dashboard?.inventory[0];
  return (
    <section className="panel management">
      <h2>Admin dashboard</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void read();
        }}
        className="admin-form"
      >
        <label>
          Dashboard access key
          <input
            type="password"
            autoComplete="off"
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </label>
        <button className="primary" disabled={!key || loading}>
          {loading
            ? "Loading…"
            : dashboard
              ? "Refresh analytics"
              : "View analytics"}
        </button>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {inventory && dashboard && (
        <>
          <div className="metrics">
            {[
              ["Seats sold", `${inventory.sold} / ${inventory.total}`],
              ["Active holds", inventory.held],
              ["Confirmed value", money(inventory.confirmed_value)],
              ["Waiting room", dashboard.queue.waiting],
              ["Guests admitted", dashboard.queue.admitted],
              ["Seat waitlist", dashboard.waitlist],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <div className="data-block">
            <h3>Booking history</h3>
            {dashboard.history.length ? (
              dashboard.history.map((item) => (
                <p key={item.status}>
                  {item.status} <strong>{item.count}</strong>
                </p>
              ))
            ) : (
              <p>No bookings yet.</p>
            )}
            <h3>Refunds</h3>
            {dashboard.refunds.length ? (
              dashboard.refunds.map((item) => (
                <p key={item.disposition}>
                  {item.disposition.replaceAll("_", " ")}{" "}
                  <strong>
                    {item.count} · {money(Number(item.amount))}
                  </strong>
                </p>
              ))
            ) : (
              <p>No refunds yet.</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function BookingApp() {
  const [event, setEvent] = useState<EventInfo>();
  const [seats, setSeats] = useState<Seat[]>([]);
  const [selected, setSelected] = useState<string>();
  const [queue, setQueue] = useState<Queue>({});
  const [account, setAccount] = useState<Account>(emptyAccount);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [connection, setConnection] = useState(false);
  const [tab, setTab] = useState<"seats" | "tickets" | "admin">("seats");
  const [status, setStatus] = useState<{ message: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [retry, setRetry] = useState(0);
  const [payment, setPayment] = useState<{
    booking: Booking;
    order: Checkout;
  }>();
  const [showQr, setShowQr] = useState<string>();
  const paymentDialog = useRef<HTMLDialogElement>(null);
  const request = useRef<{ seat: string; key: string } | undefined>(undefined);
  const loading = useRef<Promise<void> | undefined>(undefined);
  const eventPath = event ? "/events/" + event.id : "";
  const focusSeat = seats.find((seat) => seat.id === selected);
  const ownHold = account.bookings.find(
    (booking) => booking.seat_id === selected && booking.status === "held",
  );
  const otherHold = account.bookings.find(
    (booking) => booking.status === "held",
  );
  const activeHold = ownHold ?? otherHold;
  const deadline = activeHold
    ? Math.max(
        0,
        Math.ceil(
          (new Date(activeHold.expires_at).getTime() - now - offset) / 1000,
        ),
      )
    : 0;
  const waitlist = account.waitlist.some(
    (item) => item.seat_id === selected && item.event_id === event?.id,
  );
  const owned = account.bookings.some(
    (item) =>
      item.seat_id === selected &&
      item.event_id === event?.id &&
      item.status === "confirmed",
  );
  const remaining = seats.filter((seat) => seat.status === "available").length;
  const queueAdmitted =
    queue.admitted && Date.parse(queue.admitted_until ?? "") > now + offset;
  const tell = (message: string, error = false) =>
    setStatus({ message, error });

  const refresh = useCallback(async () => {
    if (!eventPath) return;
    if (loading.current) return loading.current;
    loading.current = Promise.all([
      api<Seat[]>(eventPath + "/seats"),
      api<Queue>(eventPath + "/queue"),
      api<Account>("/me"),
    ])
      .then(([map, waiting, profile]) => {
        setSeats(map);
        setQueue(waiting);
        setAccount(profile);
        setOffset(profile.serverTime - Date.now());
        setReady(true);
      })
      .finally(() => {
        loading.current = undefined;
      });
    return loading.current;
  }, [eventPath]);

  useEffect(() => {
    let live = true;
    api("/session")
      .then(() => api<EventInfo[]>("/events"))
      .then((events) => {
        if (!live) return;
        if (!events[0]) throw new Error("No events are on sale.");
        setEvent(events[0]);
      })
      .catch((error) => {
        if (live) setStatus({ message: describe(error), error: true });
      });
    return () => {
      live = false;
    };
  }, [retry]);

  useEffect(() => {
    if (!event) return;
    let stopped = false,
      socket: WebSocket | undefined,
      reconnect: number | undefined;
    let pending = false;
    let running = false;
    const update = async () => {
      if (stopped) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        do {
          pending = false;
          await refresh();
          if (!stopped) setConnection(socket?.readyState === WebSocket.OPEN);
        } while (pending && !stopped);
      } catch {
        if (!stopped) setConnection(false);
      } finally {
        running = false;
      }
    };
    const connect = () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(
        protocol + "//" + location.host + "/ws/" + event.id,
      );

      socket.onmessage = update;
      socket.onclose = () => {
        if (!stopped) {
          setConnection(false);
          reconnect = window.setTimeout(connect, 1800);
        }
      };
    };
    update();
    connect();
    const poll = window.setInterval(update, 3500);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      stopped = true;
      clearInterval(poll);
      clearInterval(tick);
      clearTimeout(reconnect);
      socket?.close();
    };
  }, [event, refresh]);

  useEffect(() => {
    if (payment && !paymentDialog.current?.open)
      paymentDialog.current?.showModal();
  }, [payment]);

  useEffect(() => {
    if (!payment) return;
    const current = account.bookings.find(
      (item) => item.id === payment.booking.id,
    );
    if (
      current?.status !== "held" ||
      Date.parse(current.expires_at) <= now + offset
    ) {
      setPayment(undefined);
      setStatus({
        message:
          current?.status === "confirmed"
            ? "Booking confirmed."
            : "This hold has ended. Select another seat.",
        error: current?.status !== "confirmed",
      });
    }
  }, [payment, account, now, offset]);

  async function action(work: () => Promise<void>) {
    setBusy(true);
    setStatus(undefined);
    try {
      await work();
    } catch (error) {
      tell(describe(error), true);
    } finally {
      try {
        // Let a background refresh finish, then read the committed action.
        await loading.current?.catch(() => {});
        await refresh();
      } catch {
        /* The next poll restores the view. */
      }
      setBusy(false);
    }
  }

  function reserve() {
    if (!focusSeat) return;
    const seat = focusSeat.id;
    request.current =
      request.current?.seat === seat
        ? request.current
        : { seat, key: crypto.randomUUID() };
    const key = request.current.key;
    void action(async () => {
      const held = await post<Booking>(
        eventPath + "/seats/" + seat + "/hold",
        {},
        { "Idempotency-Key": key },
      );
      request.current = undefined;
      if (held.status === "held") tell("Seat " + seat + " is held for you.");
      else tell("The earlier hold has ended. Select Reserve again.", true);
    });
  }

  function pay(booking: Booking) {
    void action(async () => {
      const order = await post<Checkout>(
        "/bookings/" + booking.id + "/checkout",
      );
      if (order.mode === "simulator") {
        setPayment({ booking, order });
        return;
      }
      const receipt = await openPayment(order);
      if (!receipt) {
        tell("Checkout closed. Your hold remains active until its timer ends.");
        return;
      }
      paymentNotice(
        await post<{ status: string }>(
          "/bookings/" + booking.id + "/verify",
          receipt,
        ),
      );
    });
  }

  function paymentNotice(result: { status: string }) {
    if (result.status === "applied") {
      tell("Booking confirmed. Your QR ticket is ready.");
      setTab("tickets");
    } else if (result.status === "failed")
      tell("Test payment failed. You can retry while your seat is held.", true);
    else if (result.status === "pending")
      tell("Payment is awaiting capture. Check My tickets for an update.");
    else
      tell(
        "This payment could not confirm the hold. Check My tickets for the refund status.",
        true,
      );
  }

  return (
    <>
      <header className="top">
        <div className="wrap nav">
          <Brand />
          <nav aria-label="Main menu">
            <button
              className={tab === "seats" ? "current" : ""}
              onClick={() => setTab("seats")}
            >
              Book seats
            </button>
            <button
              className={tab === "tickets" ? "current" : ""}
              onClick={() => setTab("tickets")}
            >
              My tickets
            </button>
            <button
              className={tab === "admin" ? "current" : ""}
              onClick={() => setTab("admin")}
            >
              Admin
            </button>
          </nav>
        </div>
      </header>
      <main className="wrap">
        <section className="hero">
          <div className="hero-copy">
            <p className="hero-label">Live music</p>
            <h1>{event?.title ?? "SeatLock"}</h1>
            {event && (
              <p className="event-meta">
                <span>{showDate(event.starts_at)} IST</span>
                <span>{event.venue}</span>
              </p>
            )}
          </div>
        </section>
        {status && (
          <p
            className={"notice " + (status.error ? "error" : "")}
            role={status.error ? "alert" : "status"}
          >
            {status.message}
          </p>
        )}
        {!event && (
          <section className="panel management">
            {status?.error ? (
              <button
                className="secondary"
                onClick={() => {
                  setStatus(undefined);
                  setRetry(retry + 1);
                }}
              >
                Retry
              </button>
            ) : (
              "Loading event…"
            )}
          </section>
        )}
        {tab === "seats" && event && (
          <div className="booking-layout">
            <section className="panel map-panel">
              <div className="section-title">
                <div>
                  <h2>Choose your seat</h2>
                  <p>
                    {ready
                      ? `${remaining} of ${seats.length} seats available`
                      : "Loading seats…"}
                  </p>
                </div>
                <span className="connection">
                  <i className={connection ? "online" : ""} />
                  {connection ? "Live availability" : "Refreshing periodically"}
                </span>
              </div>
              <div className="map-scroll">
                <div className="map-inner">
                  <div className="stage">
                    <span>Stage</span>
                  </div>
                  <div className="seat-rows" aria-label="Seat map">
                    {[...new Set(seats.map((seat) => seat.row_label))].map(
                      (row) => (
                        <div className="seat-row" key={row}>
                          <span className="row-label">{row}</span>
                          {seats
                            .filter((seat) => seat.row_label === row)
                            .map((seat) => (
                              <button
                                key={seat.id}
                                aria-label={`Seat ${seat.id}, ${seat.status === "confirmed" ? "booked" : seat.status}, ${money(seat.price)}`}
                                aria-pressed={selected === seat.id}
                                className={`seat ${tierClass(seat.tier)} ${seat.status} ${selected === seat.id ? "chosen" : ""}`}
                                onClick={() => setSelected(seat.id)}
                              >
                                {seat.number}
                              </button>
                            ))}
                          <span className="row-label">{row}</span>
                        </div>
                      ),
                    )}
                  </div>
                </div>
              </div>
              <div className="legend">
                <span>
                  <i className="swatch front" />
                  Front row
                </span>
                <span>
                  <i className="swatch floor" />
                  Floor
                </span>
                <span>
                  <i className="swatch gallery" />
                  Gallery
                </span>
                <span>
                  <i className="swatch held" />
                  Held
                </span>
                <span>
                  <i className="swatch confirmed" />
                  Booked
                </span>
              </div>
            </section>
            <aside className="panel order">
              <h2>Your booking</h2>
              {!queueAdmitted && !ownHold && (
                <div className="queue">
                  <strong>Virtual waiting room</strong>
                  <p>
                    {queue.position
                      ? `Position ${queue.position} · This page updates automatically.`
                      : "Enter the waiting room to reserve a seat."}
                  </p>
                  {!queue.position && (
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          await post(eventPath + "/queue");
                        })
                      }
                    >
                      Join waiting room
                    </button>
                  )}
                </div>
              )}
              {queueAdmitted && (
                <p className="valid">Admitted · You can reserve a seat</p>
              )}
              {focusSeat ? (
                <div className="selection">
                  <div>
                    <strong>Seat {focusSeat.id}</strong>
                    <span>
                      {focusSeat.tier} · Row {focusSeat.row_label}
                    </span>
                  </div>
                  <strong>{money(focusSeat.price)}</strong>
                </div>
              ) : (
                <p className="muted">
                  Select a seat on the map to see its price and availability.
                </p>
              )}
              {focusSeat &&
                queueAdmitted &&
                !ownHold &&
                !owned &&
                focusSeat.status === "available" && (
                  <button
                    className="primary full"
                    disabled={busy}
                    onClick={reserve}
                  >
                    Reserve seat
                  </button>
                )}
              {focusSeat &&
                !ownHold &&
                !owned &&
                (waitlist ||
                  (queueAdmitted && focusSeat.status !== "available")) && (
                  <button
                    className="secondary full"
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        const path =
                          eventPath + "/seats/" + focusSeat.id + "/waitlist";
                        if (waitlist) {
                          await api(path, { method: "DELETE" });
                          tell("You left the seat waitlist.");
                        } else {
                          await post(path);
                          tell(
                            "Waitlist joined. Any offer will appear here and in My tickets.",
                          );
                        }
                      })
                    }
                  >
                    {waitlist ? "Leave seat waitlist" : "Join seat waitlist"}
                  </button>
                )}
              {activeHold && (
                <div className="hold-box">
                  <div>
                    <strong>Seat {activeHold.seat_id} on hold</strong>
                    <span className="timer">{countdown(deadline)}</span>
                  </div>
                  <p>Complete payment before the hold expires.</p>
                  <button
                    className="primary full"
                    disabled={busy || deadline === 0}
                    onClick={() => pay(activeHold)}
                  >
                    Pay {money(activeHold.amount)}
                  </button>
                  <button
                    className="plain"
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        await post("/bookings/" + activeHold.id + "/cancel");
                        tell("Seat released.");
                      })
                    }
                  >
                    Release seat
                  </button>
                </div>
              )}
            </aside>
          </div>
        )}
        {tab === "tickets" && (
          <section className="panel management">
            <h2>My tickets</h2>
            {!account.bookings.length && !account.waitlist.length && (
              <p className="muted">
                Your holds and confirmed tickets will appear here.
              </p>
            )}
            {account.waitlist.map((item) => (
              <div className="ticket" key={item.event_id + item.seat_id}>
                <div>
                  <strong>Seat {item.seat_id}</strong>
                  <p>Waiting for this seat</p>
                </div>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      await api(
                        "/events/" +
                          item.event_id +
                          "/seats/" +
                          item.seat_id +
                          "/waitlist",
                        { method: "DELETE" },
                      );
                    })
                  }
                >
                  Leave waitlist
                </button>
              </div>
            ))}
            {account.bookings.map((booking) => (
              <article className="ticket" key={booking.id}>
                <div>
                  <strong>
                    Seat {booking.seat_id} · {money(booking.amount)}
                  </strong>
                  <p>
                    {booking.status}
                    {booking.refund
                      ? " · " + booking.refund.replaceAll("_", " ")
                      : ""}
                  </p>
                  {showQr === booking.id && booking.status === "confirmed" && (
                    <div className="qr">
                      <img
                        src={"/api/bookings/" + booking.id + "/qr"}
                        width="160"
                        height="160"
                        alt={"QR ticket for seat " + booking.seat_id}
                      />
                      <a href={"/ticket/" + booking.ticket}>Verify ticket</a>
                    </div>
                  )}
                </div>
                <div className="ticket-actions">
                  {booking.status === "confirmed" && (
                    <button
                      className="secondary"
                      onClick={() =>
                        setShowQr(
                          showQr === booking.id ? undefined : booking.id,
                        )
                      }
                    >
                      {showQr === booking.id ? "Hide QR" : "Show QR ticket"}
                    </button>
                  )}
                  {booking.status === "held" && (
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => pay(booking)}
                    >
                      Pay now
                    </button>
                  )}
                  {(booking.status === "held" ||
                    booking.status === "confirmed") && (
                    <button
                      className="plain"
                      disabled={busy}
                      onClick={() => {
                        if (
                          booking.status === "confirmed" &&
                          !window.confirm(
                            "Cancel this ticket and request a refund?",
                          )
                        )
                          return;
                        void action(async () => {
                          await post("/bookings/" + booking.id + "/cancel");
                          tell(
                            booking.status === "confirmed"
                              ? "Ticket cancelled. Refund requested."
                              : "Seat released.",
                          );
                        });
                      }}
                    >
                      {booking.status === "confirmed"
                        ? "Cancel ticket"
                        : "Release seat"}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </section>
        )}
        {tab === "admin" && <Admin />}
      </main>
      {payment && (
        <dialog
          ref={paymentDialog}
          onCancel={() => setPayment(undefined)}
          className="payment-dialog"
          aria-labelledby="payment-heading"
        >
          <h2 id="payment-heading">Test checkout</h2>
          <p>
            Seat {payment.booking.seat_id} · {money(payment.order.amount)}
          </p>
          <div className="dialog-actions">
            <button
              className="primary"
              disabled={busy}
              onClick={() => {
                setPayment(undefined);
                void action(async () =>
                  paymentNotice(
                    await post(
                      "/bookings/" + payment.booking.id + "/simulate",
                      { success: true },
                    ),
                  ),
                );
              }}
            >
              Simulate success
            </button>
            <button
              className="secondary"
              disabled={busy}
              onClick={() => {
                setPayment(undefined);
                void action(async () =>
                  paymentNotice(
                    await post(
                      "/bookings/" + payment.booking.id + "/simulate",
                      { success: false },
                    ),
                  ),
                );
              }}
            >
              Simulate failure
            </button>
            <button className="plain" onClick={() => setPayment(undefined)}>
              Close
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}

const ticket = location.pathname.match(/^\/ticket\/([a-f0-9-]+)$/i);
createRoot(document.getElementById("root")!).render(
  ticket ? <Verification token={ticket[1]} /> : <BookingApp />,
);
