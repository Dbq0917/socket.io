#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  BOARD_EVENTS,
  BoardClientState,
  BoardHub,
  CompactNameIndex,
  NotificationWindowState,
  ReplaySession,
  SharedNotificationGate,
  buildReplayPlan,
  renderBoardSvg,
} from "../examples/collaborative-board/lib/index.mjs";

const passed = [];
const failures = [];

class LocalConnection {
  constructor(id, onSend = null) {
    this.id = id;
    this.sent = [];
    this.handlers = new Map();
    this.onSend = onSend;
    this.closeHandler = null;
    this.closed = false;
    this.closeCalls = 0;
  }

  send(event, payload) {
    const record = { event, payload, at: performance.now() };
    this.sent.push(record);
    this.onSend?.(event, payload, record);
  }

  on(event, handler) {
    this.handlers.set(event, handler);
  }

  onClose(handler) {
    this.closeHandler = handler;
  }

  close() {
    this.closed = true;
    this.closeCalls += 1;
    this.closeHandler?.("local-close");
  }

  async receive(event, payload) {
    const handler = this.handlers.get(event);
    assert.ok(handler, `missing server handler for ${event}`);
    return handler(payload);
  }

  eventRecords(event) {
    return this.sent.filter((record) => record.event === event);
  }

  lastEvent(event) {
    return [...this.sent].reverse().find((record) => record.event === event) ?? null;
  }
}

async function check(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL  ${name} -- ${error?.message ?? error}`);
    if (error?.stack) {
      console.error(error.stack.split("\n").slice(1, 6).join("\n"));
    }
  }
}

await check("compact board-name index keeps 2,000 names and supports deletion", () => {
  const index = new CompactNameIndex({ initialCapacity: 64, maxLoad: 0.65 });
  for (let indexValue = 0; indexValue < 2000; indexValue += 1) {
    index.add(`board-${indexValue}`);
  }
  assert.equal(index.stats().liveNames, 2000);
  assert.equal(index.add("board-0"), index.get("board-0"));
  assert.ok(index.stats().indexBytes < 2 * 1024 * 1024);
  assert.equal(index.delete("board-1"), true);
  assert.equal(index.has("board-1"), false);
  assert.equal(index.delete("board-1"), false);
  assert.equal(index.stats().liveNames, 1999);
  const chineseId = index.add("协同画板-2131");
  assert.equal(index.getName(chineseId), "协同画板-2131");
  index.compact();
  assert.equal(index.stats().liveNames, 2000);
  index.clear();
  assert.equal(index.stats().liveNames, 0);
  assert.ok(index.stats().indexBytes < 200_000);
});

await check("chat and board roll calls report the same canonical seat count", () => {
  const hub = new BoardHub();
  hub.createBoard({ boardId: "board-seat", meetingId: "meeting-seat", name: "席位板" });
  const chatConnection = new LocalConnection("chat-conn");
  const boardConnection = new LocalConnection("board-conn");
  const chatClient = new BoardClientState({ userId: "person-2131", surface: "chat" });
  const boardClient = new BoardClientState({ userId: "person-2131", surface: "board" });

  hub.attachConnection(chatConnection, {
    meetingId: "meeting-seat",
    userId: "person-2131",
    displayName: "工单当事人",
    surface: "chat",
    tabId: "chat-sidebar-tab",
  });
  hub.attachConnection(boardConnection, {
    meetingId: "meeting-seat",
    userId: "person-2131",
    displayName: "工单当事人",
    surface: "board",
    tabId: "board-window-tab",
  });
  hub.joinBoard("chat-conn", { boardId: "board-seat" });
  hub.joinBoard("board-conn", { boardId: "board-seat" });

  const chatRollCall = hub.rollCall("meeting-seat");
  const boardRollCall = hub.rollCall("meeting-seat");
  assert.equal(chatRollCall.seatCount, 1);
  assert.equal(boardRollCall.seatCount, 1);
  assert.deepEqual(chatRollCall.surfaceCounts, { chat: 1, board: 1 });
  const seat = chatRollCall.seats[0];
  assert.equal(seat.endpointCount, 2);
  assert.deepEqual(seat.surfaces.sort(), ["board", "chat"]);

  const removed = hub.removeSeat("meeting-seat", "person-2131", "host-removed");
  assert.equal(removed.endpoints.length, 2);
  assert.equal(chatConnection.closed, true);
  assert.equal(boardConnection.closed, true);
  for (const connection of [chatConnection, boardConnection]) {
    assert.equal(connection.eventRecords(BOARD_EVENTS.SEAT_REMOVED).length, 1);
    assert.equal(connection.eventRecords(BOARD_EVENTS.KICK).length, 1);
    assert.equal(connection.lastEvent(BOARD_EVENTS.KICK).payload.screen, "black");
  }
  for (const [connection, client] of [
    [chatConnection, chatClient],
    [boardConnection, boardClient],
  ]) {
    for (const record of connection.sent) {
      client.handleEvent(record.event, record.payload);
    }
    assert.equal(client.kicked, true);
    assert.equal(client.screenState, "black");
  }
  assert.equal(hub.rollCall("meeting-seat").seatCount, 0);
  assert.equal(hub.connections.size, 0);
  assert.throws(
    () =>
      hub.attachConnection(new LocalConnection("late-kick-conn"), {
        meetingId: "meeting-seat",
        userId: "person-2131",
        surface: "board",
      }),
    /SEAT_REMOVED/,
  );

  hub.restoreSeat("meeting-seat", "person-2131");
  const replacement = new LocalConnection("replacement-conn");
  hub.attachConnection(replacement, {
    meetingId: "meeting-seat",
    userId: "person-2131",
    surface: "board",
    tabId: "replacement-tab",
  });
  assert.equal(hub.rollCall("meeting-seat").seatCount, 1);
  hub.close();
});

await check("acknowledgement retry targets only missing users and stays idempotent", async () => {
  const hub = new BoardHub();
  hub.createBoard({ boardId: "board-ack", meetingId: "meeting-ack" });
  const adaClient = new BoardClientState({ userId: "ada" });
  const graceClient = new BoardClientState({ userId: "grace" });
  const adaConnection = new LocalConnection("ada-conn", (event, payload) =>
    adaClient.handleEvent(event, payload),
  );
  const graceConnection = new LocalConnection("grace-conn", (event, payload) =>
    graceClient.handleEvent(event, payload),
  );

  hub.attachConnection(adaConnection, {
    meetingId: "meeting-ack",
    userId: "ada",
    surface: "board",
    tabId: "ada-tab",
  });
  hub.attachConnection(graceConnection, {
    meetingId: "meeting-ack",
    userId: "grace",
    surface: "board",
    tabId: "grace-tab",
  });
  hub.joinBoard("ada-conn", { boardId: "board-ack" });
  hub.joinBoard("grace-conn", { boardId: "board-ack" });

  const requestId = "req-two-people-one-answer";
  const snapshot = hub.requestAcknowledgement({
    boardId: "board-ack",
    requestId,
    payload: { question: "请应答" },
    userIds: ["ada", "grace"],
  });
  assert.equal(snapshot.recipientCount, 2);
  assert.equal(snapshot.ackedCount, 0);
  assert.equal(adaConnection.eventRecords(BOARD_EVENTS.REQUEST).length, 1);
  assert.equal(graceConnection.eventRecords(BOARD_EVENTS.REQUEST).length, 1);
  assert.equal(adaClient.requests.get(requestId).receivedFrames, 1);
  assert.equal(graceClient.requests.get(requestId).receivedFrames, 1);

  await adaConnection.receive(BOARD_EVENTS.ACK, {
    requestId,
    deliveryId: `${requestId}:ada`,
    ackId: "ack-ada-stable",
  });
  assert.equal(hub.ackLedger.ackedCount(requestId), 1);

  const retry = hub.retryPendingAcknowledgement(requestId);
  assert.deepEqual(retry.retried.map((item) => item.userId), ["grace"]);
  assert.equal(adaConnection.eventRecords(BOARD_EVENTS.REQUEST_RETRY).length, 0);
  assert.equal(adaConnection.eventRecords(BOARD_EVENTS.REQUEST).length, 1);
  assert.equal(graceConnection.eventRecords(BOARD_EVENTS.REQUEST).length, 1);
  assert.equal(graceConnection.eventRecords(BOARD_EVENTS.REQUEST_RETRY).length, 1);

  const retryPayload = graceConnection.lastEvent(BOARD_EVENTS.REQUEST_RETRY).payload;
  const duplicateClientResult = graceClient.handleEvent(BOARD_EVENTS.REQUEST_RETRY, retryPayload);
  assert.equal(duplicateClientResult.duplicate, true);
  assert.equal(graceClient.requests.get(requestId).acceptedDeliveries.size, 1);

  await graceConnection.receive(BOARD_EVENTS.ACK, {
    requestId,
    deliveryId: `${requestId}:grace`,
    ackId: "ack-grace-stable",
  });
  const complete = hub.ackLedger.snapshot(requestId);
  assert.equal(complete.complete, true);
  assert.equal(complete.ackedCount, 2);

  await adaConnection.receive(BOARD_EVENTS.ACK, {
    requestId,
    deliveryId: `${requestId}:ada`,
    ackId: "ack-ada-stable",
  });
  assert.equal(hub.ackLedger.snapshot(requestId).duplicateAcks, 1);
  assert.ok(adaConnection.eventRecords(BOARD_EVENTS.REQUEST_SETTLED).length >= 1);
  hub.close();
});

await check("one notification reaches both windows but flashes and badges count once per user", () => {
  const hub = new BoardHub();
  hub.createBoard({ boardId: "board-notice", meetingId: "meeting-notice" });
  const gate = new SharedNotificationGate();
  const windowA = new NotificationWindowState({ userId: "same-user", gate });
  const windowB = new NotificationWindowState({ userId: "same-user", gate });
  const connectionA = new LocalConnection("window-a", (event, payload) => {
    if (event === BOARD_EVENTS.NOTIFICATION) windowA.ingest(payload);
    if (event === BOARD_EVENTS.NOTIFICATION_UNREAD) windowA.setUnread(payload.unreadCount);
  });
  const connectionB = new LocalConnection("window-b", (event, payload) => {
    if (event === BOARD_EVENTS.NOTIFICATION) windowB.ingest(payload);
  });

  hub.attachConnection(connectionA, {
    meetingId: "meeting-notice",
    userId: "same-user",
    surface: "board",
    tabId: "browser-window-a",
  });
  hub.attachConnection(connectionB, {
    meetingId: "meeting-notice",
    userId: "same-user",
    surface: "board",
    tabId: "browser-window-b",
  });
  hub.joinBoard("window-a", { boardId: "board-notice" });
  hub.joinBoard("window-b", { boardId: "board-notice" });

  for (let index = 1; index <= 3; index += 1) {
    hub.publishNotification({
      boardId: "board-notice",
      userIds: ["same-user"],
      notificationId: `notice-${index}`,
      title: `通知 ${index}`,
      body: "跨窗口",
    });
  }

  assert.equal(connectionA.eventRecords(BOARD_EVENTS.NOTIFICATION).length, 3);
  assert.equal(connectionB.eventRecords(BOARD_EVENTS.NOTIFICATION).length, 3);
  assert.equal(gate.flashCount, 3);
  assert.equal(windowA.flashCount + windowB.flashCount, 3);
  assert.equal(windowA.receivedFrames, 3);
  assert.equal(windowB.receivedFrames, 3);
  assert.equal(windowA.unread, 3);
  assert.equal(windowB.unread, 3);

  const repeatedFrame = connectionA.lastEvent(BOARD_EVENTS.NOTIFICATION).payload;
  const repeated = windowA.ingest(repeatedFrame);
  assert.equal(repeated.duplicate, true);
  assert.equal(gate.flashCount, 3);

  connectionA.receive(BOARD_EVENTS.NOTIFICATION_READ, { all: true });
  assert.equal(hub.notifications.unreadCount("same-user"), 0);
  assert.equal(windowA.unread, 0);
  hub.close();
});

await check("client merges canonical sequence into an optimistic operation echo", () => {
  const client = new BoardClientState({ userId: "drawer" });
  const optimistic = {
    id: "local-stroke-1",
    kind: "stroke",
    boardId: "board-client",
    points: [
      [0, 0],
      [10, 10],
    ],
    color: "#111827",
    width: 3,
  };
  assert.equal(client.applyOperation(optimistic).accepted, true);
  assert.equal(client.latestSeq, 0);
  const canonicalEcho = { ...optimistic, seq: 7, serverTs: 1234 };
  const result = client.applyOperation(canonicalEcho);
  assert.equal(result.duplicate, true);
  assert.equal(client.duplicateOperations, 1);
  assert.equal(client.latestSeq, 7);
  assert.equal(client.operationsById.get("local-stroke-1").seq, 7);
  assert.equal(client.visibleStrokes.length, 1);
});

await check("late join replays history, eraser and cursor stay separate, replay aligns, export keeps margin", () => {
  const hub = new BoardHub();
  const boardId = "board-history";
  hub.createBoard({ boardId, meetingId: "meeting-history", name: "历史板" });
  const artistConnection = new LocalConnection("artist-conn");
  hub.attachConnection(artistConnection, {
    meetingId: "meeting-history",
    userId: "artist",
    surface: "board",
    tabId: "artist-tab",
  });
  hub.joinBoard("artist-conn", { boardId });

  hub.handleOperation("artist-conn", {
    id: "stroke-top-left",
    kind: "stroke",
    ts: 1000,
    serverTs: 1000,
    color: "#111827",
    width: 8,
    points: [
      [0, 0],
      [60, 0],
      [120, 0],
      [120, 80],
    ],
  });
  hub.handleOperation("artist-conn", {
    id: "stroke-bottom-right",
    kind: "stroke",
    ts: 1100,
    serverTs: 1100,
    color: "#111827",
    width: 8,
    points: [
      [1800, 1000],
      [1920, 1080],
    ],
  });
  hub.handleOperation("artist-conn", {
    id: "erase-top-left",
    kind: "erase",
    ts: 1200,
    serverTs: 1200,
    region: { x: 60, y: 0, radius: 30 },
  });
  hub.handleOperation("artist-conn", {
    id: "stroke-keep",
    kind: "stroke",
    ts: 1300,
    serverTs: 1300,
    color: "#2563eb",
    width: 3,
    points: [
      [200, 200],
      [300, 220],
    ],
  });
  hub.handleOperation("artist-conn", {
    id: "stroke-bottom-left-edge",
    kind: "stroke",
    ts: 1400,
    serverTs: 1400,
    color: "#dc2626",
    width: 8,
    points: [
      [0, 1080],
      [8, 1080],
    ],
  });
  hub.handleCursor("artist-conn", { x: 500, y: 600, color: "#2563eb" });

  const board = hub.requireBoard(boardId);
  assert.equal(board.log.operations.length, 5);
  assert.equal(board.cursors.snapshot().length, 1);
  assert.ok(!board.log.operations.some((operation) => operation.kind === "cursor"));

  const lateConnection = new LocalConnection("late-conn");
  hub.attachConnection(lateConnection, {
    meetingId: "meeting-history",
    userId: "late-joiner",
    surface: "board",
    tabId: "late-tab",
  });
  hub.joinBoard("late-conn", { boardId, lastSeq: 0 });
  const lateClient = new BoardClientState({ userId: "late-joiner" });
  for (const record of lateConnection.sent) {
    lateClient.handleEvent(record.event, record.payload);
  }
  assert.equal(lateClient.syncState, "synced");
  assert.equal(lateClient.historyComplete, true);
  assert.equal(lateClient.latestSeq, 5);
  assert.deepEqual(
    lateClient.visibleStrokes.map((stroke) => stroke.id).sort(),
    ["stroke-bottom-left-edge", "stroke-bottom-right", "stroke-keep"],
  );

  const operations = board.log.operations;
  const plan = buildReplayPlan(operations);
  assert.deepEqual(
    plan.map((frame) => frame.seq),
    [1, 2, 3, 4, 5],
  );
  assert.ok(plan.every((frame, index) => index === 0 || frame.atMs >= plan[index - 1].atMs));
  assert.ok(!plan.some((frame) => frame.kind === "cursor"));

  const timedReplay = new ReplaySession(operations);
  timedReplay.playThrough(150);
  assert.equal(timedReplay.applied, 2);
  const replay = new ReplaySession(operations);
  replay.playAll();
  assert.deepEqual(
    replay.strokes.map((stroke) => stroke.id).sort(),
    ["stroke-bottom-left-edge", "stroke-bottom-right", "stroke-keep"],
  );

  const exported = hub.exportBoard(boardId, { padding: 32, notes: ["边角必须留安全边距"] });
  assert.equal(exported.counts.visibleStrokes, 3);
  const viewBox = exported.projection.viewBox;
  assert.ok(viewBox.x < -4, `left edge clipped: ${viewBox.x}`);
  assert.ok(viewBox.y + viewBox.height > 1084, `bottom edge clipped: ${viewBox.y + viewBox.height}`);
  assert.ok(exported.svg.includes('viewBox="-36.00 166.50 1992.00 949.50"'));
  assert.ok(exported.svg.includes("M0.00 1080.00"));
  assert.ok(exported.svg.includes("M1800.00 1000.00"));
  assert.ok(exported.markdown.includes("可见笔迹：3"));
  assert.ok(exported.markdown.includes("规范席位数：2"));
  assert.ok(renderBoardSvg([]).includes("<svg"));
  hub.close();
});

await check("500 canonical users receive every round without transport loss", () => {
  const hub = new BoardHub();
  const boardId = "board-scale-correctness";
  hub.createBoard({ boardId, meetingId: "meeting-scale" });
  const sinks = [];
  for (let userIndex = 0; userIndex < 500; userIndex += 1) {
    const sink = new LocalConnection(`sink-${userIndex}`);
    sink.rounds = 0;
    const originalSend = sink.send.bind(sink);
    sink.send = (event, payload) => {
      if (event === BOARD_EVENTS.ROUND) sink.rounds += 1;
      originalSend(event, payload);
    };
    hub.attachConnection(sink, {
      meetingId: "meeting-scale",
      userId: `user-${userIndex}`,
      surface: "board",
      tabId: `tab-${userIndex}`,
    });
    hub.joinBoard(sink.id, { boardId });
    sinks.push(sink);
  }
  for (let round = 1; round <= 12; round += 1) {
    const result = hub.dispatchRound(boardId);
    assert.equal(result.recipients, 500);
    assert.equal(result.roundSeq, round);
  }
  for (const sink of sinks) {
    assert.equal(sink.rounds, 12);
  }
  assert.equal(hub.rollCall("meeting-scale").seatCount, 500);
  hub.close();
});

console.log(`\nACCEPTANCE RESULT: ${passed.length} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`- ${failure.name}: ${failure.error?.message ?? failure.error}`);
  }
  process.exit(1);
}
console.log("COLLABORATIVE BOARD ACCEPTANCE OK");
