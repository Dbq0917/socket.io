import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Server } from "socket.io";
import { io } from "socket.io-client";
import {
  SeatHub,
  SeatClientState,
  FileHistoryStore,
  attachSeatAssistant,
  SEAT_EVENTS,
} from "./lib/index.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 5000, label = "condition") => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await sleep(20);
  }
};

const historyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "seat-assistant-e2e-"));
const history = new FileHistoryStore({ root: historyRoot });
const hub = new SeatHub({ history, presenceGraceMs: 5000 });
const httpServer = http.createServer();
const ioServer = new Server(httpServer, { transports: ["websocket"] });
attachSeatAssistant(ioServer, hub);

await new Promise((resolve, reject) => {
  httpServer.listen(0, "127.0.0.1", resolve);
  httpServer.on("error", reject);
});
const port = httpServer.address().port;
const agentId = "e2e-agent";
const tabId = "e2e-tab";
const roomId = `seat:${agentId}`;
const clientState = new SeatClientState({ agentId, tabId });
const receivedSequences = [];

function bindClient(socket) {
  socket.on(SEAT_EVENTS.MESSAGE, (message) => {
    receivedSequences.push(message.seq);
    clientState.ingest(message);
  });
  socket.on(SEAT_EVENTS.SYNC_END, (payload) => clientState.completeSync(payload));
  socket.on(SEAT_EVENTS.SYNC_ERROR, (payload) => clientState.failSync(payload));
}

function connectClient() {
  const socket = io(`http://127.0.0.1:${port}`, {
    transports: ["websocket"],
    auth: { seat: { agentId, tabId } },
  });
  bindClient(socket);
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}

const firstSocket = await connectClient();
clientState.beginSync();
firstSocket.emit(SEAT_EVENTS.SYNC, { agentId, tabId, lastSeq: 0 });
await waitFor(() => clientState.syncState === "synced", 5000, "initial sync");

for (let seq = 1; seq <= 5; seq += 1) {
  hub.publish({ agentId, payload: Buffer.alloc(1024, seq) });
}
await waitFor(() => clientState.accepted === 5, 5000, "five live messages");
if (clientState.contiguousThrough !== 5) {
  throw new Error(`bad cursor ${clientState.contiguousThrough}`);
}

firstSocket.close();
await waitFor(
  () => hub.presence.snapshot(roomId).tabs.some((tab) => tab.state === "reconnecting"),
  5000,
  "presence grace state",
);
if (hub.presence.count(roomId) !== 1) {
  throw new Error("grace count changed");
}

for (let seq = 6; seq <= 8; seq += 1) {
  hub.publish({ agentId, payload: Buffer.alloc(1024, seq) });
}

const secondSocket = await connectClient();
clientState.beginSync();
secondSocket.emit(SEAT_EVENTS.SYNC, {
  agentId,
  tabId,
  lastSeq: clientState.contiguousThrough,
});
await waitFor(
  () => clientState.syncState === "synced" && clientState.accepted === 8,
  5000,
  "reconnect sync",
);
await sleep(100);

if (clientState.duplicates !== 0) {
  throw new Error(`unexpected duplicates ${clientState.duplicates}`);
}
if (JSON.stringify(receivedSequences) !== JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8])) {
  throw new Error(`unexpected sequence order: ${receivedSequences.join(",")}`);
}
const presence = hub.presence.snapshot(roomId);
if (presence.onlineTabs !== 1 || presence.reconnectingTabs !== 0) {
  throw new Error(`bad presence after reconnect: ${JSON.stringify(presence)}`);
}

secondSocket.close();
ioServer.close();
httpServer.close();
hub.close();
history.close();
fs.rmSync(historyRoot, { recursive: true, force: true });
console.log(
  "SOCKET.IO E2E OK",
  JSON.stringify({
    accepted: clientState.accepted,
    duplicates: clientState.duplicates,
    syncLatencyMs: Number(clientState.syncLatencyMs?.toFixed(2)),
  }),
);
