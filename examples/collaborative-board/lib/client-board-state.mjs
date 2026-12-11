import { BOARD_EVENTS, createId } from "./events.mjs";
import {
  applyDocumentOperation,
  createDocumentState,
  visibleStrokes,
} from "./board-document.mjs";
import { NotificationWindowState, SharedNotificationGate } from "./notification-center.mjs";

export class BoardClientState {
  constructor(options = {}) {
    this.userId = String(options.userId ?? "anonymous");
    this.displayName = String(options.displayName ?? this.userId);
    this.tabId = String(options.tabId ?? createId("tab"));
    this.surface = String(options.surface ?? "board");
    this.notifications = new NotificationWindowState({
      userId: this.userId,
      gate: options.notificationGate ?? new SharedNotificationGate(),
    });

    this.documentState = createDocumentState();
    this.operationIds = new Set();
    this.operationsById = new Map();
    this.duplicateOperations = 0;
    this.cursors = new Map();
    this.requests = new Map();

    this.syncState = "idle";
    this.historyComplete = false;
    this.latestSeq = 0;
    this.seatSnapshot = null;
    this.kicked = false;
    this.screenState = "live";
    this.kickReason = null;
    this.lastError = null;
  }

  get visibleStrokes() {
    return visibleStrokes(this.documentState);
  }

  get unreadNotifications() {
    return this.notifications.unread;
  }

  get notificationFlashes() {
    return this.notifications.flashCount;
  }

  beginSync() {
    this.syncState = "syncing";
    this.historyComplete = false;
  }

  applyOperation(payload) {
    if (!payload || !payload.id) {
      return { accepted: false, reason: "MISSING_OPERATION_ID" };
    }
    if (this.operationIds.has(payload.id)) {
      this.duplicateOperations += 1;
      this.latestSeq = Math.max(this.latestSeq, Number(payload.seq) || 0);
      const storedOperation = this.operationsById.get(payload.id);
      if (storedOperation && Number(payload.seq) > 0) {
        this.operationsById.set(payload.id, { ...storedOperation, ...payload });
      }
      return { accepted: false, duplicate: true, operationId: payload.id };
    }
    this.operationIds.add(payload.id);
    this.operationsById.set(payload.id, payload);
    applyDocumentOperation(this.documentState, payload);
    this.latestSeq = Math.max(this.latestSeq, Number(payload.seq) || 0);
    return { accepted: true, duplicate: false, operationId: payload.id };
  }

  applyCursor(payload) {
    const key = String(payload.endpointId ?? `${payload.userId}:${payload.tabId ?? "cursor"}`);
    this.cursors.set(key, payload);
    return { accepted: true, key };
  }

  applyNotificationUnread(payload) {
    return this.notifications.setUnread(payload.unreadCount);
  }

  handleRequest(payload, retry = false) {
    const requestId = String(payload.requestId);
    const deliveryId = String(payload.deliveryId ?? requestId);
    let requestState = this.requests.get(requestId);
    if (!requestState) {
      requestState = {
        requestId,
        deliveryId,
        receivedFrames: 0,
        acceptedDeliveries: new Set(),
        ackIds: new Set(),
        lastAttempt: 0,
      };
      this.requests.set(requestId, requestState);
    }

    requestState.receivedFrames += 1;
    requestState.lastAttempt = Math.max(requestState.lastAttempt, Number(payload.attempt ?? 0));
    const duplicateDelivery = requestState.acceptedDeliveries.has(deliveryId);
    if (!duplicateDelivery) {
      requestState.acceptedDeliveries.add(deliveryId);
    }

    const ackId = `ack:${requestId}:${deliveryId}`;
    requestState.ackIds.add(ackId);
    return {
      accepted: !duplicateDelivery,
      duplicate: duplicateDelivery,
      retry,
      shouldAck: true,
      ack: {
        event: BOARD_EVENTS.ACK,
        payload: {
          requestId,
          deliveryId,
          userId: this.userId,
          tabId: this.tabId,
          ackId,
          attempt: Number(payload.attempt ?? 0),
        },
      },
    };
  }

  markKicked(payload = {}) {
    this.kicked = true;
    this.screenState = "black";
    this.kickReason = String(payload.reason ?? "removed");
    this.syncState = "kicked";
    return { kicked: true, screenState: this.screenState };
  }

  handleEvent(event, payload = {}) {
    switch (event) {
      case BOARD_EVENTS.SNAPSHOT:
        this.seatSnapshot = payload.seats ?? null;
        this.syncState = "syncing";
        if (Number.isFinite(Number(payload.latestSeq))) {
          this.latestSeq = Math.max(this.latestSeq, Number(payload.latestSeq));
        }
        return { type: "snapshot" };
      case BOARD_EVENTS.OPERATION:
        return { type: "operation", ...this.applyOperation(payload) };
      case BOARD_EVENTS.HISTORY_END:
        this.historyComplete = true;
        this.syncState = "synced";
        this.latestSeq = Math.max(this.latestSeq, Number(payload.latestSeq ?? this.latestSeq));
        return { type: "history-end" };
      case BOARD_EVENTS.SEAT_SNAPSHOT:
        this.seatSnapshot = payload;
        return { type: "seats" };
      case BOARD_EVENTS.SEAT_REMOVED:
      case BOARD_EVENTS.KICK:
        return { type: "kick", ...this.markKicked(payload) };
      case BOARD_EVENTS.CURSOR:
        return { type: "cursor", ...this.applyCursor(payload) };
      case BOARD_EVENTS.NOTIFICATION:
        return { type: "notification", ...this.notifications.ingest(payload) };
      case BOARD_EVENTS.NOTIFICATION_UNREAD:
        return { type: "unread", unread: this.applyNotificationUnread(payload) };
      case BOARD_EVENTS.REQUEST:
        return { type: "request", ...this.handleRequest(payload, false) };
      case BOARD_EVENTS.REQUEST_RETRY:
        return { type: "request-retry", ...this.handleRequest(payload, true) };
      case BOARD_EVENTS.ERROR:
        this.lastError = payload;
        return { type: "error", error: payload };
      default:
        return { type: "ignored", event };
    }
  }
}
