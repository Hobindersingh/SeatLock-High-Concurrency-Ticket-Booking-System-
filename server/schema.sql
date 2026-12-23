CREATE TABLE IF NOT EXISTS events (
  id text PRIMARY KEY,
  title text NOT NULL,
  venue text NOT NULL,
  starts_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS seats (
  event_id text NOT NULL REFERENCES events(id),
  id text NOT NULL,
  row_label text NOT NULL,
  number integer NOT NULL,
  tier text NOT NULL,
  price integer NOT NULL CHECK (price > 0),
  PRIMARY KEY (event_id, id)
);

CREATE TABLE IF NOT EXISTS bookings (
  id uuid PRIMARY KEY,
  event_id text NOT NULL,
  seat_id text NOT NULL,
  customer uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('held','confirmed','expired','cancelled')),
  expires_at timestamptz NOT NULL,
  amount integer NOT NULL CHECK (amount > 0),
  order_id text UNIQUE,
  checkout_claim uuid,
  checkout_claim_until timestamptz,
  payment_mode text CHECK (payment_mode IN ('simulator','razorpay')),
  payment_id text UNIQUE,
  ticket uuid UNIQUE,
  request_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (customer, request_key),
  FOREIGN KEY (event_id, seat_id) REFERENCES seats(event_id, id),
  CHECK (status <> 'confirmed' OR (payment_id IS NOT NULL AND ticket IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_booking
  ON bookings(event_id,seat_id) WHERE status IN ('held','confirmed');
CREATE INDEX IF NOT EXISTS due_holds ON bookings(expires_at) WHERE status='held';
CREATE INDEX IF NOT EXISTS customer_bookings ON bookings(customer, created_at DESC);

CREATE TABLE IF NOT EXISTS seat_waitlist (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL,
  seat_id text NOT NULL,
  customer uuid NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','offered','left')),
  offer uuid REFERENCES bookings(id),
  FOREIGN KEY (event_id, seat_id) REFERENCES seats(event_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_wait_per_customer ON seat_waitlist(event_id,seat_id,customer)
  WHERE state='waiting';
CREATE INDEX IF NOT EXISTS due_offers ON seat_waitlist(event_id,seat_id,sequence)
  WHERE state='waiting';
CREATE INDEX IF NOT EXISTS customer_waitlist ON seat_waitlist(customer, sequence DESC);

CREATE TABLE IF NOT EXISTS admission (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL REFERENCES events(id),
  customer uuid NOT NULL,
  admitted_until timestamptz,
  last_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (event_id,customer)
);
CREATE INDEX IF NOT EXISTS admission_queue ON admission(event_id,sequence) WHERE admitted_until IS NULL;
CREATE INDEX IF NOT EXISTS admission_active ON admission(event_id,admitted_until) WHERE admitted_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS captures (
  id text PRIMARY KEY,
  booking uuid NOT NULL REFERENCES bookings(id),
  amount integer NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('applied','refund_pending','refund_submitted','refunded','refund_failed')),
  refund_id text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error text
);
CREATE INDEX IF NOT EXISTS refunds_due ON captures(next_attempt)
  WHERE disposition IN ('refund_pending','refund_submitted');

CREATE TABLE IF NOT EXISTS outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS stale_admissions ON admission(last_seen) WHERE admitted_until IS NULL;
CREATE INDEX IF NOT EXISTS active_admission_expiry ON admission(admitted_until) WHERE admitted_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS captures_booking ON captures(booking);

