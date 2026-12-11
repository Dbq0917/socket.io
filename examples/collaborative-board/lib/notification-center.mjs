import { createId } from "./events.mjs";

export class NotificationService {
  constructor() {
    this.recordsById = new Map();
    this.statesByUser = new Map();
    this.sequence = 0;
  }

  _userState(userId) {
    let state = this.statesByUser.get(userId);
    if (!state) {
      state = { notificationIds: [], seenIds: new Set(), readSequence: 0 };
      this.statesByUser.set(userId, state);
    }
    return state;
  }

  publish(input) {
    const notificationId = String(input.notificationId ?? createId("notification"));
    const existing = this.recordsById.get(notificationId);
    if (existing) {
      return existing;
    }

    const userIds = [...new Set((input.userIds ?? []).map(String))];
    const record = {
      notificationId,
      seq: (this.sequence += 1),
      meetingId: String(input.meetingId ?? "meeting-default"),
      boardId: String(input.boardId ?? "board-main"),
      kind: String(input.kind ?? "board-notification"),
      title: String(input.title ?? "画板通知"),
      body: String(input.body ?? ""),
      createdAt: input.createdAt ?? Date.now(),
      userIds,
    };
    this.recordsById.set(notificationId, record);
    for (const userId of userIds) {
      this._userState(userId).notificationIds.push(notificationId);
    }
    return record;
  }

  unreadCount(userId) {
    const state = this.statesByUser.get(String(userId));
    if (!state) {
      return 0;
    }
    return state.notificationIds.filter((id) => !state.seenIds.has(id)).length;
  }

  markRead(userId, notificationId) {
    const state = this._userState(String(userId));
    const id = String(notificationId);
    if (this.recordsById.has(id) && state.notificationIds.includes(id)) {
      state.seenIds.add(id);
    }
    return this.unreadCount(userId);
  }

  markAllRead(userId) {
    const state = this._userState(String(userId));
    for (const id of state.notificationIds) {
      state.seenIds.add(id);
    }
    return 0;
  }

  payloadForUser(record, userId) {
    return {
      event: "board:notification",
      notificationId: record.notificationId,
      seq: record.seq,
      meetingId: record.meetingId,
      boardId: record.boardId,
      kind: record.kind,
      title: record.title,
      body: record.body,
      createdAt: record.createdAt,
      userId: String(userId),
      unreadCount: this.unreadCount(userId),
    };
  }
}

export class SharedNotificationGate {
  constructor() {
    this.claimedKeys = new Set();
    this.flashCount = 0;
  }

  claimFlash(userId, notificationId) {
    const key = `${String(userId)}:${String(notificationId)}`;
    if (this.claimedKeys.has(key)) {
      return false;
    }
    this.claimedKeys.add(key);
    this.flashCount += 1;
    return true;
  }

  reset() {
    this.claimedKeys.clear();
    this.flashCount = 0;
  }
}

export class NotificationWindowState {
  constructor(options = {}) {
    this.userId = String(options.userId ?? "anonymous");
    this.gate = options.gate ?? new SharedNotificationGate();
    this.receivedFrames = 0;
    this.duplicateFrames = 0;
    this.acceptedIds = new Set();
    this.flashCount = 0;
    this.unread = 0;
  }

  ingest(payload) {
    this.receivedFrames += 1;
    const notificationId = String(payload.notificationId);
    this.unread = Number.isFinite(Number(payload.unreadCount))
      ? Number(payload.unreadCount)
      : this.unread;

    if (this.acceptedIds.has(notificationId)) {
      this.duplicateFrames += 1;
      return { accepted: false, duplicate: true, flashed: false };
    }

    this.acceptedIds.add(notificationId);
    const flashed = this.gate.claimFlash(this.userId, notificationId);
    if (flashed) {
      this.flashCount += 1;
    }
    return { accepted: true, duplicate: false, flashed };
  }

  setUnread(count) {
    this.unread = Math.max(0, Number(count) || 0);
    return this.unread;
  }
}
