#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SeatHub,
  SeatClientState,
  FileHistoryStore,
  MemoryHistoryStore,
  PresenceRegistry,
  attachSeatAssistant,
  roomForAgent,
  SEAT_EVENTS,
} from "../examples/seat-assistant/lib/index.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactsDir = path.join(repoRoot, "artifacts");
fs.mkdirSync(artifactsDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL  ${name} -- ${error?.message || error}`);
    if (error?.stack) {
      console.error(error.stack.split("\n").slice(1, 5).join("\n"));
    }
  }
}

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(artifactsDir, prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makePayload(seq, size = 8192) {
  return Buffer.alloc(size, 0x41 + (seq % 26));
}

function makeMessage(seq, agentId = "seat-9001", size = 8192) {
  return {
    messageId: `${agentId}:${seq}`,
    agentId,
    seq,
    roomId: roomForAgent(agentId),
    createdAt: Date.now(),
    payload: makePayload(seq, size),
  };
}

class LocalConnection {
  constructor(id, onSend) {
    this.id = id;
    this.onSend = onSend;
    this.sent = [];
    this.handlers = new Map();
  }

  send(event, payload) {
    const record = { event, payload, at: performance.now() };
    this.sent.push(record);
    this.onSend?.(event, payload, record);
  }

  on(event, handler) {
    this.handlers.set(event, handler);
  }

  async receive(event, payload) {
    const handler = this.handlers.get(event);
    assert.ok(handler, `missing server handler for ${event}`);
    return handler(payload);
  }

  eventCount(event) {
    return this.sent.filter((record) => record.event === event).length;
  }

  lastEvent(event) {
    return [...this.sent].reverse().find((record) => record.event === event);
  }
}

await check("110 raw frames collapse to 70 unique messages and badge stays 70", () => {
  const client = new SeatClientState({ agentId: "seat-9001", tabId: "tab-a" });
  const frames = [];

  for (let seq = 1; seq <= 70; seq += 1) {
    frames.push({ event: SEAT_EVENTS.MESSAGE, payload: makeMessage(seq) });
  }
  for (let seq = 1; seq <= 40; seq += 1) {
    frames.push({ event: SEAT_EVENTS.MESSAGE, payload: makeMessage(seq) });
  }

  for (const frame of frames) {
    client.handleEvent(frame.event, frame.payload);
  }

  assert.equal(frames.length, 110);
  assert.equal(client.accepted, 70);
  assert.equal(client.duplicates, 40);
  assert.equal(client.badge(), 70);
  assert.equal(client.contiguousThrough, 70);
});

await check("reconnect replays exactly the 30 outage messages and stays under 800ms", async () => {
  const dir = createTempDir("seat-accept-reconnect-");
  const history = new FileHistoryStore({ root: dir, maxOpenFds: 128 });
  const hub = new SeatHub({ history, presenceGraceMs: 60_000 });
  let cleanupError = null;

  try {
    const client = new SeatClientState({ agentId: "seat-9001", tabId: "tab-1" });
    const oldConnection = new LocalConnection("conn-old", (event, payload) => {
      client.handleEvent(event, payload);
    });
    hub.attachConnection(oldConnection, { agentId: "seat-9001", tabId: "tab-1" });

    client.beginSync();
    await oldConnection.receive(SEAT_EVENTS.SYNC, {
      agentId: "seat-9001",
      tabId: "tab-1",
      lastSeq: 0,
    });
    assert.equal(client.syncState, "synced");

    for (let seq = 1; seq <= 40; seq += 1) {
      hub.publish({ agentId: "seat-9001", payload: makePayload(seq) });
    }
    assert.equal(client.accepted, 40);
    assert.equal(client.contiguousThrough, 40);

    hub.handleConnectionClose("conn-old");

    for (let seq = 41; seq <= 70; seq += 1) {
      hub.publish({ agentId: "seat-9001", payload: makePayload(seq) });
    }
    assert.equal(client.accepted, 40);

    const newConnection = new LocalConnection("conn-new", (event, payload) => {
      client.handleEvent(event, payload);
    });
    hub.attachConnection(newConnection, { agentId: "seat-9001", tabId: "tab-1" });

    client.beginSync();
    const startedAt = performance.now();
    await newConnection.receive(SEAT_EVENTS.SYNC, {
      agentId: "seat-9001",
      tabId: "tab-1",
      lastSeq: client.contiguousThrough,
    });
    const wallMs = performance.now() - startedAt;

    const messageRecords = newConnection.sent.filter(
      (record) => record.event === SEAT_EVENTS.MESSAGE,
    );
    assert.equal(messageRecords.length, 30);
    assert.deepEqual(
      messageRecords.map((record) => record.payload.seq),
      Array.from({ length: 30 }, (_, index) => index + 41),
    );
    assert.equal(newConnection.lastEvent(SEAT_EVENTS.SYNC_END).payload.latestSeq, 70);
    assert.equal(client.accepted, 70);
    assert.equal(client.duplicates, 0);
    assert.equal(client.syncState, "synced");
    assert.ok(client.syncLatencyMs !== null && client.syncLatencyMs < 800);
    assert.ok(wallMs < 800);
    assert.equal(messageRecords.at(-1).payload.seq, 70);
    assert.equal(messageRecords.at(-1).payload.payload.length, 8192);

    await newConnection.receive(SEAT_EVENTS.READ, { agentId: "seat-9001", seq: 70 });
    assert.equal(client.badge(), 0);
    assert.equal(newConnection.lastEvent(SEAT_EVENTS.UNREAD).payload.unread, 0);
  } finally {
    try {
      hub.close();
      history.close();
      removeDir(dir);
    } catch (error) {
      cleanupError = error;
    }
  }
  assert.equal(cleanupError, null);
});

await check("three tabs keep one stable presence count through a short reconnect", async () => {
  const presence = new PresenceRegistry({ graceMs: 35 });
  const hub = new SeatHub({ history: new MemoryHistoryStore(), presence });
  const roomId = roomForAgent("presence-agent");
  const connections = [];

  try {
    for (let tab = 1; tab <= 3; tab += 1) {
      const connection = new LocalConnection(`presence-conn-${tab}`);
      hub.attachConnection(connection, {
        agentId: "presence-agent",
        tabId: `presence-tab-${tab}`,
      });
      connections.push(connection);
    }

    assert.equal(presence.count(roomId), 3);
    hub.handleConnectionClose("presence-conn-2");
    assert.equal(presence.count(roomId), 3);
    let snapshot = presence.snapshot(roomId);
    assert.equal(snapshot.onlineTabs, 3);
    assert.equal(snapshot.reconnectingTabs, 1);

    const replacement = new LocalConnection("presence-conn-2b");
    hub.attachConnection(replacement, {
      agentId: "presence-agent",
      tabId: "presence-tab-2",
    });
    await sleep(70);
    assert.equal(presence.count(roomId), 3);

    hub.handleConnectionClose("presence-conn-2b");
    await sleep(80);
    assert.equal(presence.count(roomId), 2);
    snapshot = presence.snapshot(roomId);
    assert.deepEqual(
      snapshot.tabs.map((tab) => tab.tabId).sort(),
      ["presence-tab-1", "presence-tab-3"],
    );
    assert.ok(connections[0].eventCount(SEAT_EVENTS.PRESENCE) >= 2);
  } finally {
    hub.close();
  }
});

await check("disabled compensation returns a sync error instead of false synced state", async () => {
  const hub = new SeatHub({
    history: new MemoryHistoryStore(),
    compensationEnabled: false,
  });
  const client = new SeatClientState({ agentId: "disabled-agent", tabId: "disabled-tab" });
  const connection = new LocalConnection("disabled-conn", (event, payload) => {
    client.handleEvent(event, payload);
  });

  try {
    hub.attachConnection(connection, { agentId: "disabled-agent", tabId: "disabled-tab" });
    client.beginSync();
    await connection.receive(SEAT_EVENTS.SYNC, {
      agentId: "disabled-agent",
      tabId: "disabled-tab",
      lastSeq: 0,
    });

    assert.equal(client.syncState, "error");
    assert.equal(client.syncError, "COMPENSATION_DISABLED");
    assert.equal(connection.eventCount(SEAT_EVENTS.SYNC_ERROR), 1);

    for (let seq = 1; seq <= 30; seq += 1) {
      hub.publish({ agentId: "disabled-agent", payload: makePayload(seq) });
    }
    assert.equal(client.accepted, 0);
    assert.notEqual(client.syncState, "synced");
  } finally {
    hub.close();
  }
});

await check("Socket.IO binding maps socket events and presence rooms", async () => {
  const hub = new SeatHub({ history: new MemoryHistoryStore() });
  const namespaceHandlers = new Map();
  const socketHandlers = new Map();
  const sent = [];
  const fakeIo = {
    of(namespace) {
      assert.equal(namespace, "/");
      return {
        on(event, handler) {
          namespaceHandlers.set(event, handler);
        },
      };
    },
  };
  const fakeSocket = {
    id: "socket-binding-1",
    handshake: { auth: { agentId: "binding-agent", tabId: "binding-tab" } },
    emit(event, payload) {
      sent.push({ event, payload });
    },
    on(event, handler) {
      socketHandlers.set(event, handler);
    },
    join() {},
  };

  attachSeatAssistant(fakeIo, hub);
  assert.ok(namespaceHandlers.has("connection"));
  namespaceHandlers.get("connection")(fakeSocket);

  const state = hub.connections.get("socket-binding-1");
  assert.ok(state);
  assert.equal(hub.presence.count(roomForAgent("binding-agent")), 1);

  socketHandlers.get(SEAT_EVENTS.SYNC)({ lastSeq: 0 });
  assert.ok(sent.some((record) => record.event === SEAT_EVENTS.SYNC_END));
  hub.close();
});

const memoryAgents = Number(process.env.SEAT_ACCEPT_MEMORY_AGENTS ?? 500);
await check(`${memoryAgents} disconnected agents keep payloads off the heap and RSS under 180MB`, () => {
  const dir = createTempDir("seat-accept-memory-");
  const store = new FileHistoryStore({ root: dir, maxOpenFds: 512 });
  const hub = new SeatHub({ history: store, presenceGraceMs: 60_000 });
  let cleanupError = null;

  try {
    const payload = Buffer.alloc(8192, 0x7a);
    const startedAt = performance.now();
    for (let agent = 0; agent < memoryAgents; agent += 1) {
      const agentId = `memory-agent-${agent}`;
      for (let round = 0; round < 40; round += 1) {
        hub.publish({ agentId, payload });
      }
    }
    const publishMs = performance.now() - startedAt;
    global.gc?.();

    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const stats = store.stats();
    assert.equal(stats.agents, memoryAgents);
    assert.equal(stats.messages, memoryAgents * 40);
    assert.equal(stats.payloadRetainedBytes, 0);
    assert.ok(rssMb <= 180, `RSS ${rssMb.toFixed(1)}MB exceeds 180MB`);

    let verifiedMessages = 0;
    for (let agent = 0; agent < memoryAgents; agent += 1) {
      const records = store.readAfter(`memory-agent-${agent}`, 0);
      assert.equal(records.length, 40);
      assert.equal(records[39].seq, 40);
      assert.equal(records[39].payload.length, 8192);
      verifiedMessages += records.length;
    }
    assert.equal(verifiedMessages, memoryAgents * 40);

    console.log(
      `  memory-scale: ${memoryAgents} agents x 40 x 8KB, publish ${publishMs.toFixed(1)}ms, RSS ${rssMb.toFixed(1)}MB, disk payload ${(stats.payloadBytes / 1024 / 1024).toFixed(1)}MB`,
    );
  } finally {
    try {
      hub.close();
      removeDir(dir);
    } catch (error) {
      cleanupError = error;
    }
  }
  assert.equal(cleanupError, null);
});

const passed = results.length - failures.length;
console.log(`\nACCEPTANCE ${passed}/${results.length} checks passed`);
if (failures.length > 0) {
  console.error(`ACCEPTANCE FAILED: ${failures.map((item) => item.name).join(" | ")}`);
  process.exit(1);
}
console.log("ACCEPTANCE OK");
