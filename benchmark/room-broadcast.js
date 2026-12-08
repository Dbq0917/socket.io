"use strict";

/**
 * Benchmark for the room broadcast hot path (recipient selection + send).
 *
 * It builds a fully in-process topology:
 *   socket.io Server <-> engine.io Socket <-> real WebSocket transport,
 * where only the underlying ws socket is faked (frames are counted, not
 * written to a kernel socket). This exercises the exact production code
 * path of `io.to(room).emit()`:
 *   BroadcastOperator -> Adapter.broadcast -> Adapter.apply
 *   -> Client.writeToEngine -> engine.io sendPacket/flush
 *   -> WebSocket transport sendFrame
 *
 * Usage:
 *   node --expose-gc benchmark/room-broadcast.js [--json]
 *
 * Reports, over several rounds:
 *   - throughput (broadcast messages/sec) and per-message cost
 *   - heap memory before/after cycling a large number of distinct room names
 */

const { EventEmitter } = require("events");
const { Server: Engine } = require("engine.io");
const {
  Socket: EngineSocket,
} = require("../packages/engine.io/build/socket");
const {
  WebSocket: WebSocketTransport,
} = require("../packages/engine.io/build/transports/websocket");
const { Server } = require("socket.io");
const { Client } = require("../packages/socket.io/dist/client");

const JSON_OUTPUT = process.argv.includes("--json");

// topology parameters
const SOCKETS_PER_ROOM = 30; // "a few dozen recipients" per message
const ROOM_COUNT = 20; // rooms used by the throughput phase
const SOCKET_COUNT = SOCKETS_PER_ROOM * ROOM_COUNT;
const WARMUP_MESSAGES = 200000;
const ROUND_MESSAGES = 100000;
const ROUNDS = 5;
const CHURN_ROOM_NAMES = 500000; // distinct room names for the memory phase

// fake ws socket: runs the real transport code, counts frames instead of
// writing to a kernel socket
let framesSent = 0;

function createFakeWebSocket() {
  const ws = new EventEmitter();
  ws._sender = {
    sendFrame(frame, cb) {
      framesSent++;
      cb();
    },
  };
  ws.send = (data, cb) => {
    framesSent++;
    if (cb) cb();
  };
  ws.close = () => {};
  return ws;
}

function createClient(io, engine, id) {
  const ws = createFakeWebSocket();
  const req = {
    _query: { EIO: "4" },
    websocket: ws,
    connection: { remoteAddress: "127.0.0.1" },
    headers: {},
  };
  const transport = new WebSocketTransport(req, { perMessageDeflate: false });
  const conn = new EngineSocket(id, engine, transport, req, 4);
  const client = new Client(io, conn);
  client.connect("/");
  return client;
}

async function main() {
  const engine = new Engine({
    transports: ["websocket"],
    allowUpgrades: false,
    pingInterval: 1e9,
    pingTimeout: 1e9,
  });
  const io = new Server();
  io.bind(engine);
  const nsp = io.of("/");

  const clients = [];
  for (let i = 0; i < SOCKET_COUNT; i++) {
    clients.push(createClient(io, engine, "sid-" + i));
  }

  // socket registration completes on the next tick (middleware chain)
  await new Promise((resolve) => setImmediate(resolve));

  const sockets = [...nsp.sockets.values()];
  if (sockets.length !== SOCKET_COUNT) {
    throw new Error(`expected ${SOCKET_COUNT} sockets, got ${sockets.length}`);
  }

  // fixed rooms for the throughput phase
  const roomNames = [];
  for (let r = 0; r < ROOM_COUNT; r++) {
    roomNames.push("room-" + r);
  }
  sockets.forEach((socket, i) => {
    socket.join(roomNames[Math.floor(i / SOCKETS_PER_ROOM)]);
  });

  const payload = { text: "lorem ipsum dolor sit amet", ts: 1234567890 };

  function broadcastOnce(room) {
    io.to(room).emit("chat message", payload);
  }

  // throughput phase
  function runRound(messageCount) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < messageCount; i++) {
      broadcastOnce(roomNames[i % ROOM_COUNT]);
    }
    const elapsedNs = Number(process.hrtime.bigint() - start);
    return {
      messagesPerSecond: Math.round(messageCount / (elapsedNs / 1e9)),
      microsecondsPerMessage: +(elapsedNs / 1000 / messageCount).toFixed(3),
    };
  }

  // warm-up (JIT)
  runRound(WARMUP_MESSAGES);

  const rounds = [];
  for (let r = 0; r < ROUNDS; r++) {
    rounds.push(runRound(ROUND_MESSAGES));
  }

  // memory phase: cycle a large number of distinct room names through the
  // broadcast path; the heap footprint of this section must stay bounded
  global.gc();
  const memBefore = process.memoryUsage().heapUsed;

  let cursor = 0;
  for (let i = 0; i < CHURN_ROOM_NAMES; i++) {
    const room = "churn-" + i;
    // a small room: a handful of members, like a private conversation
    const members = [sockets[cursor], sockets[(cursor + 1) % SOCKET_COUNT]];
    for (const socket of members) socket.join(room);
    broadcastOnce(room);
    for (const socket of members) socket.leave(room);
    cursor = (cursor + 2) % SOCKET_COUNT;
    if (i % 50000 === 49999) global.gc();
  }

  global.gc();
  const memAfter = process.memoryUsage().heapUsed;

  // sanity: every message must have produced frames for every room member
  const expectedFrames =
    (WARMUP_MESSAGES + ROUNDS * ROUND_MESSAGES) * SOCKETS_PER_ROOM +
    CHURN_ROOM_NAMES * 2 +
    SOCKET_COUNT; // engine.io "open" packets
  if (framesSent < expectedFrames) {
    throw new Error(
      `frame count mismatch: got ${framesSent}, expected >= ${expectedFrames}`,
    );
  }

  const result = {
    rounds,
    medianMessagesPerSecond: rounds
      .map((r) => r.messagesPerSecond)
      .sort((a, b) => a - b)[Math.floor(ROUNDS / 2)],
    memory: {
      heapBeforeChurnMB: +(memBefore / 1024 / 1024).toFixed(2),
      heapAfterChurnMB: +(memAfter / 1024 / 1024).toFixed(2),
      churnGrowthMB: +((memAfter - memBefore) / 1024 / 1024).toFixed(2),
    },
    framesSent,
  };

  if (JSON_OUTPUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    rounds.forEach((r, i) => {
      console.log(
        `round ${i + 1}: ${r.messagesPerSecond} msg/s (${r.microsecondsPerMessage} µs/msg)`,
      );
    });
    console.log(`median: ${result.medianMessagesPerSecond} msg/s`);
    console.log(
      `memory: ${result.memory.heapBeforeChurnMB} MB -> ${result.memory.heapAfterChurnMB} MB ` +
        `(+${result.memory.churnGrowthMB} MB after ${CHURN_ROOM_NAMES} room names)`,
    );
  }

  process.exit(0);
}

main();
