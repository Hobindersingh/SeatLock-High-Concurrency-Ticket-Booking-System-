import amqp from "amqplib";
import { createClient } from "redis";
import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { config } from "./config.js";
import { pool, tx } from "./db.js";

const exchange = "seatlock.seats";
const release = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1]) else return 0 end`;
const localChanges = new Set();
let redis;
let rabbit;
let channel;
let connecting = false;
let reconnectAfter = 0;
let serviceClosed = false;
let listener;

export function startRedis() {
  if (!config.redisUrl) return;
  redis = createClient({
    url: config.redisUrl,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 2048,
    socket: { connectTimeout: 1500 },
  });
  redis.on("error", (error) => console.error("Redis:", error.message));
  void redis
    .connect()
    .catch((error) => console.error("Redis connect:", error.message));
}

export async function withSeatGate(event, id, customer, key, work) {
  if (!redis?.isReady) return work();
  const resource = `seatlock:hold:${event}:${id}`;
  const prefix = `${customer}:${key}:`;
  const token = prefix + randomUUID();
  let acquired;
  try {
    // SET NX GET returns the existing owner atomically on contention.
    const owner = await redis
      .withAbortSignal(AbortSignal.timeout(200))
      .set(resource, token, { NX: true, PX: 2500, GET: true });
    acquired = owner === null;
    if (!acquired && !owner.startsWith(prefix)) return null;
  } catch {
    return work();
  }
  try {
    return await work();
  } finally {
    if (acquired)
      void redis
        .eval(release, { keys: [resource], arguments: [token] })
        .catch(() => {});
  }
}

async function connectRabbit() {
  if (connecting || channel || serviceClosed || Date.now() < reconnectAfter)
    return;
  connecting = true;
  let connection;
  try {
    connection = await amqp.connect(
      config.rabbitUrl +
        (config.rabbitUrl.includes("?") ? "&" : "?") +
        "heartbeat=10",
      { timeout: 3000 },
    );
    if (serviceClosed) {
      await connection.close();
      return;
    }
    connection.on("error", (error) =>
      console.error("RabbitMQ:", error.message),
    );
    connection.once("close", () => {
      if (rabbit === connection) {
        channel = undefined;
        rabbit = undefined;
      }
    });
    const next = await connection.createConfirmChannel();
    next.on("error", (error) =>
      console.error("RabbitMQ channel:", error.message),
    );
    next.once("close", () => {
      if (channel === next) {
        channel = undefined;
        rabbit = undefined;
        void connection.close().catch(() => {});
      }
    });
    await next.assertExchange(exchange, "fanout", { durable: true });
    const queue = await next.assertQueue("", {
      exclusive: true,
      autoDelete: true,
      arguments: { "x-message-ttl": 15000 },
    });
    await next.bindQueue(queue.queue, exchange, "");
    await next.consume(
      queue.queue,
      (message) => {
        if (message) localChanges.add(message.content.toString());
      },
      { noAck: true },
    );
    rabbit = connection;
    channel = next;
  } catch (error) {
    reconnectAfter = Date.now() + 2000;
    console.error("RabbitMQ connection:", error.message);
    if (connection) await connection.close().catch(() => {});
  } finally {
    connecting = false;
  }
}

function publish(target, event) {
  return new Promise((resolve, reject) => {
    target.publish(exchange, "", Buffer.from(event), {}, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

async function listenPostgres() {
  if (listener || serviceClosed) return;
  const client = await pool.connect();
  const failed = (error) => {
    if (listener !== client) return;
    listener = undefined;
    console.error("PostgreSQL notifications:", error.message);
    client.release(true);
  };
  listener = client;
  client.on("error", failed);
  client.on("notification", (message) => {
    if (message.channel === "seatlock_seats" && message.payload)
      localChanges.add(message.payload);
  });
  try {
    await client.query("LISTEN seatlock_seats");
  } catch (error) {
    failed(error);
  }
}

export async function flushOutbox() {
  if (!config.rabbitUrl) return listenPostgres();
  if (config.rabbitUrl && !channel) {
    void connectRabbit();
    return;
  }
  return tx(async (db) => {
    const { rows } = await db.query(
      `SELECT id,event_id FROM outbox ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED`,
    );
    if (!rows.length) return;
    const events = [...new Set(rows.map((row) => row.event_id))];
    const current = channel;
    if (!current) return;
    let timer;
    try {
      await Promise.race([
        Promise.all(events.map((event) => publish(current, event))),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("RabbitMQ confirmation timeout")),
            2000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await db.query("DELETE FROM outbox WHERE id=ANY($1::bigint[])", [
      rows.map((row) => row.id),
    ]);
  });
}

export function attachRealtime(server) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on("upgrade", (req, socket, head) => {
    const path = req.url?.match(/^\/ws\/([a-z0-9-]{1,30})$/);
    if (!path || sockets.clients.size >= 5000) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.event = path[1];
      ws.isAlive = true;
      ws.on("pong", () => {
        ws.isAlive = true;
      });
      ws.on("error", () => ws.terminate());
      ws.send(JSON.stringify({ type: "ready" }));
    });
  });
  const updates = setInterval(() => {
    if (!localChanges.size) return;
    for (const ws of sockets.clients) {
      if (
        ws.readyState === WebSocket.OPEN &&
        localChanges.has(ws.event) &&
        ws.bufferedAmount < 32768
      ) {
        ws.send(JSON.stringify({ type: "seats_changed" }));
      }
    }
    localChanges.clear();
  }, 150);
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25000);
  return async () => {
    serviceClosed = true;
    clearInterval(updates);
    clearInterval(heartbeat);
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    if (listener) {
      listener.release(true);
      listener = undefined;
    }
    if (redis?.isOpen) redis.destroy();
    if (rabbit) await rabbit.close().catch(() => {});
  };
}
