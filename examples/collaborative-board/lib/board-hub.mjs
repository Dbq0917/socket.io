import { performance } from "node:perf_hooks";
import { BOARD_EVENTS, createId } from "./events.mjs";
import { SeatRegistry } from "./seat-registry.mjs";
import { NotificationService } from "./notification-center.mjs";
import { AckLedger } from "./ack-ledger.mjs";
import {
  CursorPresence,
  StrokeLog,
  buildExportProjection,
  buildMinutesMarkdown,
  reduceOperations,
  renderBoardSvg,
  visibleStrokes,
} from "./board-document.mjs";
import { BoardNameDirectory } from "./compact-name-index.mjs";

export class BoardHub {
  constructor(options = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.meetings = new Map();
    this.boards = new Map();
    this.connections = new Map();
    this.boardNames = new BoardNameDirectory(options.boardNames ?? {});
    this.notifications = new NotificationService();
    this.ackLedger = new AckLedger({ now: this.now });
    this.metrics = {
      rounds: 0,
      roundFrames: 0,
      operations: 0,
      duplicateOperations: 0,
      cursors: 0,
      notifications: 0,
      notificationFrames: 0,
      ackRequests: 0,
      retries: 0,
      kicks: 0,
    };
  }

  createMeeting(meetingId = "meeting-default", options = {}) {
    const normalizedId = String(meetingId);
    let meeting = this.meetings.get(normalizedId);
    if (!meeting) {
      meeting = {
        meetingId: normalizedId,
        registry: new SeatRegistry({
          graceMs: Number(options.graceMs ?? this.options.presenceGraceMs ?? 0),
          now: this.now,
        }),
        boardIds: new Set(),
      };
      this.meetings.set(normalizedId, meeting);
    }
    return meeting;
  }

  createBoard(input = {}) {
    const boardId = String(input.boardId ?? createId("board"));
    const existing = this.boards.get(boardId);
    if (existing) {
      return existing;
    }
    const meetingId = String(input.meetingId ?? "meeting-default");
    this.createMeeting(meetingId, { graceMs: input.graceMs });
    const name = String(input.name ?? boardId);
    const board = {
      boardId,
      meetingId,
      name,
      roundSeq: 0,
      log: new StrokeLog(),
      cursors: new CursorPresence(),
      connections: new Map(),
      createdAt: this.now(),
    };
    this.boards.set(boardId, board);
    this.meetings.get(meetingId).boardIds.add(boardId);
    this.boardNames.register(name, { boardId });
    return board;
  }

  requireBoard(boardId) {
    const board = this.boards.get(String(boardId));
    if (!board) {
      throw new Error(`BOARD_NOT_FOUND:${boardId}`);
    }
    return board;
  }

  send(connection, event, payload) {
    connection?.send?.(event, payload);
  }

  attachConnection(connection, identity = {}) {
    const meetingId = String(identity.meetingId ?? "meeting-default");
    this.createMeeting(meetingId);
    const registration = this.meetings.get(meetingId).registry.registerEndpoint({
      endpointId: connection.id,
      ...identity,
      meetingId,
    });

    const context = {
      connection,
      identity,
      meetingId,
      userId: registration.endpoint.userId,
      endpoint: registration.endpoint,
      boardId: null,
      attachedAt: this.now(),
    };
    this.connections.set(connection.id, context);

    connection.on?.(BOARD_EVENTS.JOIN, (payload) => this.joinBoard(connection.id, payload));
    connection.on?.(BOARD_EVENTS.OPERATION, (payload) => this.handleOperation(connection.id, payload));
    connection.on?.(BOARD_EVENTS.CURSOR, (payload) => this.handleCursor(connection.id, payload));
    connection.on?.(BOARD_EVENTS.ACK, (payload) => this.handleAck(connection.id, payload));
    connection.on?.(BOARD_EVENTS.NOTIFICATION_READ, (payload) =>
      this.handleNotificationRead(connection.id, payload),
    );
    connection.onClose?.(() => this.handleDisconnect(connection.id));
    return context;
  }

  joinBoard(connectionId, payload = {}) {
    const context = this.connections.get(String(connectionId));
    if (!context) {
      throw new Error(`CONNECTION_NOT_FOUND:${connectionId}`);
    }
    const boardId = String(payload.boardId ?? context.boardId ?? "");
    const board = this.requireBoard(boardId);
    if (board.meetingId !== context.meetingId) {
      throw new Error(`BOARD_MEETING_MISMATCH:${boardId}`);
    }

    context.boardId = board.boardId;
    board.connections.set(context.connection.id, context);
    const lastSeq = Number(payload.lastSeq ?? 0) || 0;
    const missedOperations = board.log.historySince(lastSeq);
    const seatSnapshot = this.meetings.get(board.meetingId).registry.snapshot(board.meetingId);

    this.send(context.connection, BOARD_EVENTS.SNAPSHOT, {
      boardId: board.boardId,
      meetingId: board.meetingId,
      name: board.name,
      latestSeq: board.log.latestSequence,
      seats: seatSnapshot,
      serverTime: this.now(),
    });
    for (const operation of missedOperations) {
      this.send(context.connection, BOARD_EVENTS.OPERATION, operation);
    }
    this.send(context.connection, BOARD_EVENTS.HISTORY_END, {
      boardId: board.boardId,
      latestSeq: board.log.latestSequence,
      delivered: missedOperations.length,
    });
    this.broadcastSeatSnapshot(board.meetingId, board.boardId);
    return {
      boardId: board.boardId,
      deliveredOperations: missedOperations.length,
      latestSeq: board.log.latestSequence,
      seatCount: seatSnapshot.seatCount,
    };
  }

  broadcastBoard(board, event, payload, options = {}) {
    const exceptConnectionId = options.exceptConnectionId ?? null;
    let recipients = 0;
    for (const [connectionId, context] of board.connections) {
      if (connectionId === exceptConnectionId) {
        continue;
      }
      context.connection.send(event, payload);
      recipients += 1;
    }
    return recipients;
  }

  broadcastSeatSnapshot(meetingId, boardId = null) {
    const normalizedMeeting = String(meetingId);
    const snapshot = this.meetings.get(normalizedMeeting).registry.snapshot(normalizedMeeting);
    if (boardId) {
      const board = this.boards.get(String(boardId));
      if (board) {
        const recipients = this.broadcastBoard(board, BOARD_EVENTS.SEAT_SNAPSHOT, snapshot);
        return { snapshot, recipients };
      }
    }
    let recipients = 0;
    for (const context of this.connections.values()) {
      if (context.meetingId === normalizedMeeting) {
        context.connection.send(BOARD_EVENTS.SEAT_SNAPSHOT, snapshot);
        recipients += 1;
      }
    }
    return { snapshot, recipients };
  }

  rollCall(meetingId) {
    return this.meetings.get(String(meetingId)).registry.rollCall(meetingId);
  }

  handleOperation(connectionId, payload) {
    const context = this.connections.get(String(connectionId));
    if (!context || !context.boardId) {
      throw new Error("CONNECTION_HAS_NO_BOARD");
    }
    const board = this.requireBoard(context.boardId);
    const result = board.log.append({
      ...payload,
      boardId: board.boardId,
      userId: context.userId,
      author: payload.author ?? context.endpoint.displayName,
    });

    if (result.duplicate) {
      this.metrics.duplicateOperations += 1;
      this.send(context.connection, BOARD_EVENTS.OPERATION, { ...result.operation, duplicate: true });
      return result;
    }

    this.metrics.operations += 1;
    this.broadcastBoard(board, BOARD_EVENTS.OPERATION, result.operation);
    return result;
  }

  handleCursor(connectionId, payload) {
    const context = this.connections.get(String(connectionId));
    if (!context || !context.boardId) {
      return null;
    }
    const board = this.requireBoard(context.boardId);
    const cursor = board.cursors.update({
      ...payload,
      endpointId: context.connection.id,
      userId: context.userId,
      tabId: context.endpoint.tabId,
      updatedAt: this.now(),
    });
    this.metrics.cursors += 1;
    this.broadcastBoard(board, BOARD_EVENTS.CURSOR, cursor, {
      exceptConnectionId: context.connection.id,
    });
    return cursor;
  }

  publishNotification(input) {
    const board = this.requireBoard(input.boardId);
    const record = this.notifications.publish({ ...input, meetingId: board.meetingId });
    let frames = 0;
    for (const userId of record.userIds) {
      const payload = this.notifications.payloadForUser(record, userId);
      for (const context of board.connections.values()) {
        if (context.userId === userId) {
          context.connection.send(BOARD_EVENTS.NOTIFICATION, payload);
          frames += 1;
        }
      }
    }
    this.metrics.notifications += 1;
    this.metrics.notificationFrames += frames;
    return { record, frames };
  }

  handleNotificationRead(connectionId, payload) {
    const context = this.connections.get(String(connectionId));
    if (!context) {
      return null;
    }
    const unreadCount = payload.all
      ? this.notifications.markAllRead(context.userId)
      : this.notifications.markRead(context.userId, payload.notificationId);
    this.send(context.connection, BOARD_EVENTS.NOTIFICATION_UNREAD, {
      userId: context.userId,
      notificationId: payload.notificationId ?? null,
      unreadCount,
    });
    return unreadCount;
  }

  restoreSeat(meetingId, userId) {
    const meeting = this.meetings.get(String(meetingId));
    if (!meeting) {
      return null;
    }
    const seat = meeting.registry.restoreSeat(meetingId, userId);
    if (!seat) {
      return null;
    }
    const snapshot = this.broadcastSeatSnapshot(meetingId);
    return { seat, snapshot: snapshot.snapshot };
  }

  _ackFrame(request, delivery, options = {}) {
    return {
      event: options.retry ? BOARD_EVENTS.REQUEST_RETRY : BOARD_EVENTS.REQUEST,
      requestId: request.requestId,
      deliveryId: delivery.deliveryId,
      userId: delivery.userId,
      attempt: delivery.attempt,
      redelivery: Boolean(options.retry),
      payload: request.payload,
      issuedAt: this.now(),
    };
  }

  requestAcknowledgement(input) {
    const board = this.requireBoard(input.boardId);
    const request = this.ackLedger.createRequest({
      requestId: input.requestId,
      boardId: board.boardId,
      payload: input.payload ?? {},
      userIds: input.userIds ?? [...new Set([...board.connections.values()].map((ctx) => ctx.userId))],
    });

    for (const userId of request.userIds) {
      const delivery = request.deliveries.get(userId);
      const targets = [...board.connections.values()].filter((context) => context.userId === userId);
      for (const context of targets) {
        context.connection.send(BOARD_EVENTS.REQUEST, this._ackFrame(request, delivery));
      }
      delivery.frames += targets.length;
      delivery.sentAt = this.now();
      delivery.state = targets.length > 0 ? "sent" : "unreachable";
    }
    this.metrics.ackRequests += 1;
    return this.ackLedger.snapshot(request.requestId);
  }

  handleAck(connectionId, ackPayload) {
    const context = this.connections.get(String(connectionId));
    if (!context) {
      return { accepted: false, unknownConnection: true };
    }
    const result = this.ackLedger.recordAck(ackPayload.requestId, {
      ...ackPayload,
      userId: context.userId,
      endpointId: context.connection.id,
    });

    if (result.complete && context.boardId) {
      const board = this.boards.get(context.boardId);
      this.broadcastBoard(board, BOARD_EVENTS.REQUEST_SETTLED, this.ackLedger.snapshot(ackPayload.requestId));
    }
    return result;
  }

  retryPendingAcknowledgement(requestId) {
    const request = this.ackLedger.getRequest(requestId);
    if (!request) {
      throw new Error(`ACK_REQUEST_NOT_FOUND:${requestId}`);
    }
    const board = this.requireBoard(request.boardId);
    const retried = [];
    for (const userId of this.ackLedger.pendingUserIds(requestId)) {
      const delivery = request.deliveries.get(userId);
      delivery.attempt += 1;
      const targets = [...board.connections.values()].filter((context) => context.userId === userId);
      for (const context of targets) {
        context.connection.send(BOARD_EVENTS.REQUEST_RETRY, this._ackFrame(request, delivery, { retry: true }));
      }
      delivery.frames += targets.length;
      delivery.state = "retrying";
      retried.push({ userId, targetConnections: targets.length, attempt: delivery.attempt });
    }
    this.metrics.retries += retried.length;
    return { requestId, retried, snapshot: this.ackLedger.snapshot(requestId) };
  }

  dispatchRound(boardId, input = {}) {
    const board = this.requireBoard(boardId);
    board.roundSeq += 1;
    const roundSeq = board.roundSeq;
    const startedAt = performance.now();
    const payload = {
      event: BOARD_EVENTS.ROUND,
      boardId: board.boardId,
      roundSeq,
      sequence: roundSeq,
      issuedAt: this.now(),
      batchSize: Number(input.batchSize ?? 1),
      items: input.items ?? null,
    };
    const recipients = this.broadcastBoard(board, BOARD_EVENTS.ROUND, payload);
    const elapsedMs = performance.now() - startedAt;
    this.metrics.rounds += 1;
    this.metrics.roundFrames += recipients;
    return { roundSeq, recipients, elapsedMs };
  }

  removeSeat(meetingId, userId, reason = "host-removed") {
    const result = this.meetings.get(String(meetingId)).registry.removeSeat(meetingId, userId, reason);
    if (!result) {
      return null;
    }
    for (const endpoint of result.endpoints) {
      const context = this.connections.get(endpoint.endpointId);
      if (!context) {
        continue;
      }
      this.send(context.connection, BOARD_EVENTS.SEAT_REMOVED, {
        meetingId,
        userId,
        reason,
        endpointId: endpoint.endpointId,
      });
      this.send(context.connection, BOARD_EVENTS.KICK, {
        meetingId,
        userId,
        reason,
        screen: "black",
      });
      this.connections.delete(endpoint.endpointId);
      for (const board of this.boards.values()) {
        board.connections.delete(endpoint.endpointId);
      }
      this.metrics.kicks += 1;
      try {
        context.connection.close?.();
      } catch {
        // The connection may already be closed; registry state is authoritative.
      }
    }
    const snapshot = this.broadcastSeatSnapshot(meetingId);
    return { ...result, snapshot: snapshot.snapshot };
  }

  handleDisconnect(connectionId) {
    const id = String(connectionId);
    const context = this.connections.get(id);
    if (!context) {
      return null;
    }
    this.connections.delete(id);
    this.meetings.get(context.meetingId)?.registry.unregisterEndpoint(id);
    if (context.boardId) {
      const board = this.boards.get(context.boardId);
      board?.connections.delete(id);
      if (board) {
        this.broadcastSeatSnapshot(context.meetingId, board.boardId);
      }
    }
    return context;
  }

  exportBoard(boardId, input = {}) {
    const board = this.requireBoard(boardId);
    const documentState = reduceOperations(board.log.operations);
    const strokes = visibleStrokes(documentState);
    const projection = buildExportProjection(strokes, { padding: input.padding ?? 32 });
    const svg = renderBoardSvg(strokes, { padding: projection.padding });
    const seatSnapshot = this.meetings.get(board.meetingId).registry.snapshot(board.meetingId);
    const markdown = buildMinutesMarkdown({
      boardId: board.boardId,
      boardName: board.name,
      meetingId: board.meetingId,
      exportedAt: this.now(),
      seatCount: seatSnapshot.seatCount,
      endpointCount: seatSnapshot.endpointCount,
      operationCount: board.log.operations.length,
      visibleStrokeCount: strokes.length,
      deletedStrokeCount: documentState.deletedIds.size,
      notificationCount: this.notifications.recordsById.size,
      ackedCount: this.ackLedger.requests.size
        ? [...this.ackLedger.requests.values()].reduce((sum, request) => sum + this.ackLedger.ackedCount(request.requestId), 0)
        : 0,
      recipientCount: this.ackLedger.requests.size
        ? [...this.ackLedger.requests.values()].reduce((sum, request) => sum + request.userIds.length, 0)
        : 0,
      projection,
      notes: input.notes,
    });
    return {
      boardId: board.boardId,
      boardName: board.name,
      exportedAt: this.now(),
      markdown,
      svg,
      projection,
      counts: {
        operations: board.log.operations.length,
        visibleStrokes: strokes.length,
        deletedStrokes: documentState.deletedIds.size,
        seats: seatSnapshot.seatCount,
        endpoints: seatSnapshot.endpointCount,
      },
    };
  }

  boardState(boardId) {
    const board = this.requireBoard(boardId);
    const seatSnapshot = this.meetings.get(board.meetingId).registry.snapshot(board.meetingId);
    return {
      boardId: board.boardId,
      name: board.name,
      meetingId: board.meetingId,
      roundSeq: board.roundSeq,
      latestSeq: board.log.latestSequence,
      operationCount: board.log.operations.length,
      cursors: board.cursors.snapshot(),
      seats: seatSnapshot,
      metrics: { ...this.metrics },
    };
  }

  close() {
    for (const meeting of this.meetings.values()) {
      meeting.registry.close();
    }
    this.meetings.clear();
    this.boards.clear();
    this.connections.clear();
    this.boardNames.clear();
  }
}
