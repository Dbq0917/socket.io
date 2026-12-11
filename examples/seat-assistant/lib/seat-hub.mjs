import { MemoryHistoryStore } from "./history-store.mjs";
import { PresenceRegistry, roomForAgent } from "./presence-registry.mjs";
import { SEAT_EVENTS, messageEnvelope } from "./events.mjs";

function normalizeSeq(value) {
  const seq = Number(value);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    return 0;
  }
  return seq;
}

export class SeatHub {
  constructor(options = {}) {
    this.history = options.history ?? new MemoryHistoryStore();
    this.presence = options.presence ?? new PresenceRegistry(options.presenceOptions ?? {});
    this.compensationEnabled = options.compensationEnabled ?? true;

    this.connections = new Map();
    this.agentConnections = new Map();
    this.roomConnections = new Map();
    this.readCursors = new Map();
    this.tabCursors = new Map();

    this.presence.on("change", (roomId, snapshot) => {
      this.broadcastRoom(roomId, SEAT_EVENTS.PRESENCE, snapshot);
    });
  }

  attachConnection(connection, identity = {}) {
    if (!connection || typeof connection.id === "undefined" || typeof connection.send !== "function" || typeof connection.on !== "function") {
      throw new TypeError("connection must implement id, send(event, payload), and on(event, handler)");
    }

    const state = {
      id: String(connection.id),
      connection,
      identity,
      agentId: identity.agentId ? String(identity.agentId) : null,
      tabId: identity.tabId ? String(identity.tabId) : null,
      roomId: identity.roomId ? String(identity.roomId) : null,
      ready: false,
    };
    this.connections.set(state.id, state);

    connection.on(SEAT_EVENTS.HELLO, (payload) => this.bindIdentity(state, payload));
    connection.on(SEAT_EVENTS.SYNC, (payload) => this.handleSync(state, payload));
    connection.on(SEAT_EVENTS.ACK, (payload) => this.handleAck(state, payload));
    connection.on(SEAT_EVENTS.READ, (payload) => this.handleRead(state, payload));

    if (typeof connection.onClose === "function") {
      connection.onClose(() => this.handleConnectionClose(state.id));
    }

    if (state.agentId && state.tabId) {
      this.bindIdentity(state, identity);
    }

    return state;
  }

  bindIdentity(state, payload = {}) {
    const agentId = String(payload.agentId ?? state.agentId ?? state.identity?.agentId ?? "").trim();
    const tabId = String(payload.tabId ?? state.tabId ?? state.identity?.tabId ?? "").trim();
    if (!agentId || !tabId) {
      state.connection.send(SEAT_EVENTS.SYNC_ERROR, {
        code: "INVALID_IDENTITY",
        message: "agentId and tabId are required",
      });
      return null;
    }

    const roomId = String(payload.roomId ?? state.roomId ?? state.identity?.roomId ?? roomForAgent(agentId));
    state.agentId = agentId;
    state.tabId = tabId;
    state.roomId = roomId;

    if (!this.agentConnections.has(agentId)) {
      this.agentConnections.set(agentId, new Set());
    }
    this.agentConnections.get(agentId).add(state.id);

    if (!this.roomConnections.has(roomId)) {
      this.roomConnections.set(roomId, new Set());
    }
    this.roomConnections.get(roomId).add(state.id);

    if (typeof state.connection.join === "function") {
      state.connection.join(roomId);
    }

    return this.presence.register({
      agentId,
      tabId,
      roomId,
      connectionId: state.id,
    });
  }

  handleSync(state, payload = {}) {
    const agentId = String(payload.agentId ?? state.agentId ?? "").trim();
    const tabId = String(payload.tabId ?? state.tabId ?? "").trim();
    if (!agentId || !tabId) {
      state.connection.send(SEAT_EVENTS.SYNC_ERROR, {
        code: "INVALID_IDENTITY",
        message: "agentId and tabId are required",
      });
      return { ok: false, code: "INVALID_IDENTITY" };
    }
    if (state.agentId !== agentId || state.tabId !== tabId) {
      this.bindIdentity(state, payload);
    }

    const afterSeq = normalizeSeq(payload.lastSeq);
    if (!this.compensationEnabled) {
      state.ready = false;
      state.connection.send(SEAT_EVENTS.SYNC_ERROR, {
        code: "COMPENSATION_DISABLED",
        message: "history compensation is disabled; the client must not report synced",
        agentId,
        tabId,
        lastSeq: afterSeq,
      });
      return { ok: false, code: "COMPENSATION_DISABLED" };
    }

    const missed = this.history.readAfter(agentId, afterSeq);
    for (const record of missed) {
      state.connection.send(SEAT_EVENTS.MESSAGE, messageEnvelope(record));
    }

    const latestSeq = this.history.latestSeq(agentId);
    const readSeq = this.readCursors.get(agentId) ?? 0;
    const unread = Math.max(0, latestSeq - readSeq);

    state.ready = true;
    this.tabCursors.set(tabId, latestSeq);
    state.connection.send(SEAT_EVENTS.SYNC_END, {
      agentId,
      tabId,
      lastSeq: afterSeq,
      latestSeq,
      readSeq,
      unread,
      count: missed.length,
      complete: true,
    });

    return { ok: true, count: missed.length, latestSeq, unread };
  }

  publish(input) {
    const agentId = String(input?.agentId ?? "").trim();
    if (!agentId) {
      throw new TypeError("publish requires agentId");
    }
    if (input?.payload === undefined || input?.payload === null) {
      throw new TypeError("publish requires payload");
    }

    const record = this.history.append(agentId, {
      payload: input.payload,
      createdAt: input.createdAt,
    });
    const message = messageEnvelope(record);

    const connectionIds = this.agentConnections.get(agentId);
    if (connectionIds) {
      for (const connectionId of connectionIds) {
        const state = this.connections.get(connectionId);
        if (state?.ready) {
          state.connection.send(SEAT_EVENTS.MESSAGE, message);
        }
      }
    }

    return message;
  }

  handleAck(state, payload = {}) {
    const tabId = payload.tabId ?? state.tabId;
    if (!tabId) {
      return;
    }
    const seq = normalizeSeq(payload.seq);
    this.tabCursors.set(String(tabId), Math.max(this.tabCursors.get(String(tabId)) ?? 0, seq));
  }

  handleRead(state, payload = {}) {
    const agentId = String(payload.agentId ?? state.agentId ?? "").trim();
    if (!agentId) {
      return null;
    }
    const seq = normalizeSeq(payload.seq);
    const readSeq = Math.max(this.readCursors.get(agentId) ?? 0, seq);
    this.readCursors.set(agentId, readSeq);

    const latestSeq = this.history.latestSeq(agentId);
    const snapshot = {
      agentId,
      readSeq,
      latestSeq,
      unread: Math.max(0, latestSeq - readSeq),
    };
    this.broadcastRoom(roomForAgent(agentId), SEAT_EVENTS.UNREAD, snapshot);
    return snapshot;
  }

  broadcastRoom(roomId, event, payload) {
    const connectionIds = this.roomConnections.get(roomId);
    if (!connectionIds) {
      return;
    }
    for (const connectionId of connectionIds) {
      const state = this.connections.get(connectionId);
      state?.connection.send(event, payload);
    }
  }

  handleConnectionClose(connectionId) {
    const state = this.connections.get(String(connectionId));
    if (!state) {
      return;
    }
    this.connections.delete(state.id);
    state.ready = false;

    if (state.agentId) {
      const agentConnections = this.agentConnections.get(state.agentId);
      agentConnections?.delete(state.id);
      if (agentConnections?.size === 0) {
        this.agentConnections.delete(state.agentId);
      }
    }

    if (state.roomId) {
      const roomConnections = this.roomConnections.get(state.roomId);
      roomConnections?.delete(state.id);
      if (roomConnections?.size === 0) {
        this.roomConnections.delete(state.roomId);
      }
    }

    if (state.tabId) {
      this.presence.disconnect({
        tabId: state.tabId,
        connectionId: state.id,
      });
    }
  }

  presenceSnapshot(agentId) {
    return this.presence.snapshot(roomForAgent(agentId));
  }

  close() {
    this.presence.close();
    this.history.close?.();
    this.connections.clear();
    this.agentConnections.clear();
    this.roomConnections.clear();
  }
}
