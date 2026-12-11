import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Server } from "socket.io";
import { io } from "socket.io-client";
import {
  SeatHub,
  FileHistoryStore,
  attachSeatAssistant,
  SEAT_EVENTS,
} from "./lib/index.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, timeout = 5000, label = "condition") => {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeout) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await sleep(20);
  }
};

const historyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "seat-assistant-multi-tab-"));
const history = new FileHistoryStore({ root: historyRoot });
const hub = new SeatHub({ history, presenceGraceMs: 500 });
const httpServer = http.createServer();
const ioServer = new Server(httpServer, { transports: ["websocket"] });
attachSeatAssistant(ioServer, hub);

await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const port = httpServer.address().port;
const agentId = "multi-agent";
const roomId = `seat:${agentId}`;

function connectTab(tabId) {
  const socket = io(`http://127.0.0.1:${port}`, {
    transports: ["websocket"],
    auth: { seat: { agentId, tabId } },
  });
  const presenceSnapshots = [];
  socket.on(SEAT_EVENTS.PRESENCE, (snapshot) => presenceSnapshots.push(snapshot));
  return new Promise((resolve, reject) => {
    socket.once("connect", () => {
      socket.emit(SEAT_EVENTS.SYNC, { agentId, tabId, lastSeq: 0 });
      resolve({ socket, presenceSnapshots });
    });
    socket.once("connect_error", reject);
    setTimeout(() => reject(new Error(`connect ${tabId} timeout`)), 5000);
  });
}

const tabs = [];
for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
  tabs.push(await connectTab(tabId));
}

await waitFor(() => hub.presence.count(roomId) === 3, 5000, "three tabs");
await sleep(100);
if (hub.presence.snapshot(roomId).onlineTabs !== 3) {
  throw new Error("initial presence count is not 3");
}

tabs[1].socket.close();
await waitFor(
  () => hub.presence.snapshot(roomId).tabs.find((tab) => tab.tabId === "tab-2")?.state === "reconnecting",
  5000,
  "tab-2 grace state",
);
if (hub.presence.count(roomId) !== 3) {
  throw new Error("presence count dropped during grace period");
}
const duringGrace = hub.presence.snapshot(roomId);
if (duringGrace.reconnectingTabs !== 1 || duringGrace.activeTabs !== 2) {
  throw new Error(`bad grace snapshot: ${JSON.stringify(duringGrace)}`);
}

const replacement = await connectTab("tab-2");
await waitFor(
  () => {
    const snapshot = hub.presence.snapshot(roomId);
    return snapshot.onlineTabs === 3 && snapshot.reconnectingTabs === 0;
  },
  5000,
  "tab-2 reconnect",
);
await sleep(650);
if (hub.presence.count(roomId) !== 3) {
  throw new Error("grace timer removed a reconnected tab");
}

replacement.socket.close();
await waitFor(() => hub.presence.count(roomId) === 2, 5000, "grace expiry");
const finalSnapshot = hub.presence.snapshot(roomId);
if (
  JSON.stringify(finalSnapshot.tabs.map((tab) => tab.tabId).sort()) !==
  JSON.stringify(["tab-1", "tab-3"])
) {
  throw new Error(`bad final tabs: ${JSON.stringify(finalSnapshot.tabs)}`);
}

for (const tab of tabs) {
  tab.socket.close();
}
replacement.socket.close();
ioServer.close();
httpServer.close();
hub.close();
history.close();
fs.rmSync(historyRoot, { recursive: true, force: true });
console.log(
  "SOCKET.IO MULTI-TAB E2E OK",
  JSON.stringify({ initial: 3, grace: 3, reconnected: 3, expired: 2 }),
);
