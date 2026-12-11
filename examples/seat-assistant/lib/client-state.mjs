import { SEAT_EVENTS } from "./events.mjs";

export class SeatClientState {
  constructor(options = {}) {
    this.agentId = options.agentId ?? null;
    this.tabId = options.tabId ?? null;
    this.dedupeWindow = options.dedupeWindow ?? 65536;

    this.contiguousThrough = 0;
    this.highestSeq = 0;
    this.seenSequences = new Map();

    this.accepted = 0;
    this.duplicates = 0;
    this.invalid = 0;

    this.readSeq = 0;
    this.latestSeq = 0;
    this.unread = 0;

    this.syncState = "idle";
    this.syncError = null;
    this.syncStartedAt = 0;
    this.syncCompletedAt = 0;
    this.syncLatencyMs = null;

    this.presence = null;
    this.unreadSnapshot = null;
  }

  beginSync() {
    this.syncState = "syncing";
    this.syncError = null;
    this.syncStartedAt = performance.now();
    this.syncCompletedAt = 0;
    this.syncLatencyMs = null;
  }

  ingest(message) {
    if (!message || typeof message.seq !== "number" || !Number.isSafeInteger(message.seq) || message.seq < 1) {
      this.invalid += 1;
      return { accepted: false, duplicate: false, invalid: true };
    }

    const seq = message.seq;
    if (seq <= this.contiguousThrough || this.seenSequences.has(seq)) {
      this.duplicates += 1;
      return { accepted: false, duplicate: true, seq };
    }

    this.seenSequences.set(seq, true);
    while (this.seenSequences.size > this.dedupeWindow) {
      const oldest = this.seenSequences.keys().next().value;
      this.seenSequences.delete(oldest);
    }

    this.accepted += 1;
    this.highestSeq = Math.max(this.highestSeq, seq);
    this.latestSeq = Math.max(this.latestSeq, seq);

    if (seq === this.contiguousThrough + 1) {
      this.contiguousThrough = seq;
      while (this.seenSequences.has(this.contiguousThrough + 1)) {
        this.contiguousThrough += 1;
      }
      while (this.seenSequences.size > 0 && this.seenSequences.keys().next().value <= this.contiguousThrough) {
        this.seenSequences.delete(this.seenSequences.keys().next().value);
      }
    }

    if (seq > this.readSeq) {
      this.unread += 1;
    }

    return { accepted: true, duplicate: false, seq, messageId: message.messageId ?? `${this.agentId ?? "agent"}:${seq}` };
  }

  completeSync(payload = {}) {
    if (Number.isSafeInteger(payload.latestSeq)) {
      this.latestSeq = Math.max(this.latestSeq, payload.latestSeq);
      this.highestSeq = Math.max(this.highestSeq, payload.latestSeq);
    }
    if (Number.isSafeInteger(payload.readSeq)) {
      this.readSeq = Math.max(this.readSeq, payload.readSeq);
    }
    if (Number.isSafeInteger(payload.unread)) {
      this.unread = Math.max(0, payload.unread);
    }
    this.syncState = payload.complete === false ? "error" : "synced";
    this.syncError = payload.complete === false ? payload.errorCode ?? payload.reason ?? "sync incomplete" : null;
    this.syncCompletedAt = performance.now();
    if (this.syncStartedAt) {
      this.syncLatencyMs = this.syncCompletedAt - this.syncStartedAt;
    }
    return this.snapshot();
  }

  failSync(error) {
    this.syncState = "error";
    this.syncError = error?.code ?? error?.message ?? String(error);
    this.syncCompletedAt = performance.now();
    if (this.syncStartedAt) {
      this.syncLatencyMs = this.syncCompletedAt - this.syncStartedAt;
    }
    return this.snapshot();
  }

  applyUnread(snapshot = {}) {
    this.unreadSnapshot = snapshot;
    if (Number.isSafeInteger(snapshot.readSeq)) {
      this.readSeq = Math.max(this.readSeq, snapshot.readSeq);
    }
    if (Number.isSafeInteger(snapshot.latestSeq)) {
      this.latestSeq = Math.max(this.latestSeq, snapshot.latestSeq);
    }
    if (Number.isSafeInteger(snapshot.unread)) {
      this.unread = Math.max(0, snapshot.unread);
    }
    return this.snapshot();
  }

  applyPresence(snapshot) {
    this.presence = snapshot;
    return snapshot;
  }

  markRead(seq) {
    this.readSeq = Math.max(this.readSeq, seq);
    this.unread = Math.max(0, this.latestSeq - this.readSeq);
    return this.snapshot();
  }

  handleEvent(event, payload) {
    switch (event) {
      case SEAT_EVENTS.MESSAGE:
        return this.ingest(payload);
      case SEAT_EVENTS.SYNC_END:
        return this.completeSync(payload);
      case SEAT_EVENTS.SYNC_ERROR:
        return this.failSync(payload);
      case SEAT_EVENTS.UNREAD:
        return this.applyUnread(payload);
      case SEAT_EVENTS.PRESENCE:
        return this.applyPresence(payload);
      default:
        return null;
    }
  }

  badge() {
    return Math.max(0, this.unread);
  }

  snapshot() {
    return {
      agentId: this.agentId,
      tabId: this.tabId,
      contiguousThrough: this.contiguousThrough,
      highestSeq: this.highestSeq,
      latestSeq: this.latestSeq,
      readSeq: this.readSeq,
      unread: this.badge(),
      accepted: this.accepted,
      duplicates: this.duplicates,
      invalid: this.invalid,
      syncState: this.syncState,
      syncError: this.syncError,
      syncLatencyMs: this.syncLatencyMs,
      presence: this.presence,
    };
  }
}
