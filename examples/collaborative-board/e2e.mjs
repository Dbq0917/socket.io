import http from "node:http";
import assert from "node:assert/strict";
import { Server as SocketIoServer } from "socket.io";
import { io as SocketIoClient } from "socket.io-client";
import {
  BOARD_EVENTS,
  BoardClientState,
  BoardHub,
} from "./lib/index.mjs";
import { attachCollaborativeBoard } from "./lib/socketio-binding.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 8000, label = "condition") {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await sleep(20);
  }
}

const httpServer = http.createServer();
const ioServer = new SocketIoServer(httpServer, { maxHttpBufferSize: 4 * 1024 * 1024 });
const hub = new BoardHub();
attachCollaborativeBoard(ioServer, hub);

hub.createBoard({ boardId: "board-seat-e2e", meetingId: "meeting-e2e", name: "席位端到端" });
hub.createBoard({ boardId: "board-ack-e2e", meetingId: "meeting-e2e", name: "应答端到端" });
hub.createBoard({ boardId: "board-notice-e2e", meetingId: "meeting-e2e", name: "通知端到端" });
hub.createBoard({ boardId: "board-history-e2e", meetingId: "meeting-e2e", name: "历史端到端" });

await new Promise((resolve, reject) => {
  httpServer.listen(0, "127.0.0.1", resolve);
  httpServer.on("error", reject);
});
const port = httpServer.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

async function connectClient(label, auth) {
  const socket = SocketIoClient(baseUrl, {
    transports: ["websocket"],
    auth,
    forceNew: true,
  });
  const events = [];
  const byEvent = new Map();
  socket.onAny((event, payload) => {
    const record = { event, payload, at: Date.now() };
    events.push(record);
    if (!byEvent.has(event)) byEvent.set(event, []);
    byEvent.get(event).push(record);
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
    setTimeout(() => reject(new Error(`${label} connect timeout`)), 5000);
  });
  return { label, socket, events, byEvent };
}

async function joinClient(client, boardId, lastSeq = 0) {
  client.socket.emit(BOARD_EVENTS.JOIN, { boardId, lastSeq });
  await waitFor(
    () => client.byEvent.has(BOARD_EVENTS.HISTORY_END),
    5000,
    `${client.label} history end`,
  );
}

const results = {};

try {
  const chatClient = await connectClient("chat-surface", {
    meetingId: "meeting-e2e",
    userId: "same-person",
    displayName: "同一人",
    surface: "chat",
    tabId: "chat-tab-e2e",
  });
  const boardClient = await connectClient("board-surface", {
    meetingId: "meeting-e2e",
    userId: "same-person",
    displayName: "同一人",
    surface: "board",
    tabId: "board-tab-e2e",
  });
  await joinClient(chatClient, "board-seat-e2e");
  await joinClient(boardClient, "board-seat-e2e");
  await waitFor(
    () =>
      [...(boardClient.byEvent.get(BOARD_EVENTS.SEAT_SNAPSHOT) ?? [])].some(
        (record) => record.payload.seatCount === 1,
      ),
    5000,
    "canonical seat snapshot",
  );
  assert.equal(hub.rollCall("meeting-e2e").seatCount, 1);
  assert.deepEqual(hub.rollCall("meeting-e2e").surfaceCounts, { chat: 1, board: 1 });
  results.seatCount = 1;

  hub.removeSeat("meeting-e2e", "same-person", "host-removed-e2e");
  await waitFor(() => chatClient.byEvent.has(BOARD_EVENTS.KICK), 5000, "chat kick");
  await waitFor(() => boardClient.byEvent.has(BOARD_EVENTS.KICK), 5000, "board kick");
  await waitFor(() => chatClient.socket.disconnected, 5000, "chat socket closed");
  await waitFor(() => boardClient.socket.disconnected, 5000, "board socket closed");
  results.kickedSurfaces = 2;

  const adaClient = await connectClient("ada", {
    meetingId: "meeting-e2e",
    userId: "ada",
    surface: "board",
    tabId: "ada-tab",
  });
  const graceClient = await connectClient("grace", {
    meetingId: "meeting-e2e",
    userId: "grace",
    surface: "board",
    tabId: "grace-tab",
  });
  await joinClient(adaClient, "board-ack-e2e");
  await joinClient(graceClient, "board-ack-e2e");

  const requestId = "e2e-ack-request";
  hub.requestAcknowledgement({
    boardId: "board-ack-e2e",
    requestId,
    payload: { prompt: "真实 Socket.IO 应答" },
    userIds: ["ada", "grace"],
  });
  await waitFor(
    () => adaClient.byEvent.get(BOARD_EVENTS.REQUEST)?.length === 1,
    5000,
    "ada request",
  );
  await waitFor(
    () => graceClient.byEvent.get(BOARD_EVENTS.REQUEST)?.length === 1,
    5000,
    "grace request",
  );
  adaClient.socket.emit(BOARD_EVENTS.ACK, {
    requestId,
    deliveryId: `${requestId}:ada`,
    ackId: "e2e-ada-ack",
  });
  await waitFor(() => hub.ackLedger.ackedCount(requestId) === 1, 5000, "ada ack");

  hub.retryPendingAcknowledgement(requestId);
  await waitFor(
    () => graceClient.byEvent.get(BOARD_EVENTS.REQUEST_RETRY)?.length === 1,
    5000,
    "grace retry",
  );
  assert.equal((adaClient.byEvent.get(BOARD_EVENTS.REQUEST_RETRY) ?? []).length, 0);
  graceClient.socket.emit(BOARD_EVENTS.ACK, {
    requestId,
    deliveryId: `${requestId}:grace`,
    ackId: "e2e-grace-ack",
  });
  await waitFor(() => hub.ackLedger.isComplete(requestId), 5000, "ack complete");
  results.ack = {
    complete: true,
    adaRequests: adaClient.byEvent.get(BOARD_EVENTS.REQUEST).length,
    graceRequests: graceClient.byEvent.get(BOARD_EVENTS.REQUEST).length,
    graceRetries: graceClient.byEvent.get(BOARD_EVENTS.REQUEST_RETRY).length,
    adaRetries: (adaClient.byEvent.get(BOARD_EVENTS.REQUEST_RETRY) ?? []).length,
  };

  const roundResult = hub.dispatchRound("board-ack-e2e");
  await waitFor(
    () => adaClient.byEvent.get(BOARD_EVENTS.ROUND)?.length === 1,
    5000,
    "ada round frame",
  );
  await waitFor(
    () => graceClient.byEvent.get(BOARD_EVENTS.ROUND)?.length === 1,
    5000,
    "grace round frame",
  );
  assert.equal(roundResult.recipients, 2);
  results.round = {
    recipients: roundResult.recipients,
    adaFrames: adaClient.byEvent.get(BOARD_EVENTS.ROUND).length,
    graceFrames: graceClient.byEvent.get(BOARD_EVENTS.ROUND).length,
  };

  const noticeA = await connectClient("notice-window-a", {
    meetingId: "meeting-e2e",
    userId: "notice-user",
    surface: "board",
    tabId: "notice-window-a",
  });
  const noticeB = await connectClient("notice-window-b", {
    meetingId: "meeting-e2e",
    userId: "notice-user",
    surface: "board",
    tabId: "notice-window-b",
  });
  await joinClient(noticeA, "board-notice-e2e");
  await joinClient(noticeB, "board-notice-e2e");
  for (let index = 1; index <= 3; index += 1) {
    hub.publishNotification({
      boardId: "board-notice-e2e",
      userIds: ["notice-user"],
      notificationId: `e2e-notice-${index}`,
      title: `端到端通知 ${index}`,
    });
  }
  await waitFor(
    () => noticeA.byEvent.get(BOARD_EVENTS.NOTIFICATION)?.length === 3,
    5000,
    "notice A frames",
  );
  await waitFor(
    () => noticeB.byEvent.get(BOARD_EVENTS.NOTIFICATION)?.length === 3,
    5000,
    "notice B frames",
  );
  results.notificationFrames = {
    windowA: noticeA.byEvent.get(BOARD_EVENTS.NOTIFICATION).length,
    windowB: noticeB.byEvent.get(BOARD_EVENTS.NOTIFICATION).length,
  };

  const artist = await connectClient("artist", {
    meetingId: "meeting-e2e",
    userId: "artist",
    surface: "board",
    tabId: "artist-tab",
  });
  await joinClient(artist, "board-history-e2e");
  const operations = [
    {
      id: "e2e-stroke-edge",
      kind: "stroke",
      points: [[0, 1080], [12, 1080]],
      color: "#111827",
      width: 8,
    },
    {
      id: "e2e-stroke-main",
      kind: "stroke",
      points: [[200, 200], [400, 260], [520, 180]],
      color: "#2563eb",
      width: 4,
    },
    {
      id: "e2e-erase-main",
      kind: "erase",
      region: { x: 400, y: 260, radius: 40 },
    },
  ];
  for (const operation of operations) {
    artist.socket.emit(BOARD_EVENTS.OPERATION, operation);
  }
  await waitFor(
    () => artist.byEvent.get(BOARD_EVENTS.OPERATION)?.length >= 3,
    5000,
    "artist receives committed operations",
  );

  const late = await connectClient("late-joiner", {
    meetingId: "meeting-e2e",
    userId: "late-joiner",
    surface: "board",
    tabId: "late-tab",
  });
  await joinClient(late, "board-history-e2e", 0);
  const lateState = new BoardClientState({ userId: "late-joiner" });
  for (const record of late.events) {
    lateState.handleEvent(record.event, record.payload);
  }
  assert.equal(lateState.syncState, "synced");
  assert.deepEqual(
    lateState.visibleStrokes.map((stroke) => stroke.id).sort(),
    ["e2e-stroke-edge"],
  );
  const exportResult = hub.exportBoard("board-history-e2e", { padding: 32 });
  assert.ok(exportResult.svg.includes('viewBox="-36.00'));
  results.history = {
    synced: true,
    visibleStrokes: lateState.visibleStrokes.map((stroke) => stroke.id),
    exportViewBox: exportResult.projection.viewBox,
  };

  for (const client of [chatClient, boardClient, adaClient, graceClient, noticeA, noticeB, artist, late]) {
    client.socket.close();
  }
} finally {
  ioServer.close();
  await new Promise((resolve) => httpServer.close(resolve));
  hub.close();
}

console.log("SOCKET.IO E2E OK", JSON.stringify(results));
