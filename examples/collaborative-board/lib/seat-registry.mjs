import { createId } from "./events.mjs";

export class SeatRegistry {
  constructor(options = {}) {
    this.graceMs = Number(options.graceMs ?? 0);
    this.now = options.now ?? (() => Date.now());
    this.meetings = new Map();
    this.endpoints = new Map();
    this.listeners = new Set();
    this.graceTimers = new Map();
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event, payload) {
    for (const listener of this.listeners) {
      listener(event, payload);
    }
  }

  _meeting(meetingId) {
    let seats = this.meetings.get(meetingId);
    if (!seats) {
      seats = new Map();
      this.meetings.set(meetingId, seats);
    }
    return seats;
  }

  _timerKey(meetingId, userId) {
    return `${meetingId}\u0000${userId}`;
  }

  _cancelGrace(meetingId, userId) {
    const key = this._timerKey(meetingId, userId);
    const timer = this.graceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(key);
    }
  }

  registerEndpoint(input) {
    const meetingId = String(input.meetingId ?? "meeting-default");
    const userId = String(input.userId ?? "");
    if (!userId || userId === "undefined" || userId === "null") {
      throw new Error("SEAT_USER_ID_REQUIRED");
    }

    const seats = this._meeting(meetingId);
    let seat = seats.get(userId);
    if (!seat) {
      seat = {
        meetingId,
        userId,
        displayName: String(input.displayName ?? userId),
        status: "active",
        createdAt: this.now(),
        updatedAt: this.now(),
        endpoints: new Map(),
        graceUntil: null,
        removedReason: null,
      };
      seats.set(userId, seat);
    }

    if (seat.status === "removed") {
      const error = new Error(`SEAT_REMOVED:${meetingId}:${userId}`);
      error.code = "SEAT_REMOVED";
      error.meetingId = meetingId;
      error.userId = userId;
      throw error;
    }

    this._cancelGrace(meetingId, userId);
    seat.graceUntil = null;
    seat.updatedAt = this.now();

    const endpointId = String(input.endpointId ?? createId("endpoint"));
    const tabId = String(input.tabId ?? endpointId);
    const endpoint = {
      endpointId,
      meetingId,
      userId,
      tabId,
      surface: String(input.surface ?? "board"),
      deviceId: String(input.deviceId ?? tabId),
      connectedAt: this.now(),
      lastSeen: this.now(),
    };
    seat.endpoints.set(endpointId, endpoint);
    this.endpoints.set(endpointId, endpoint);
    this.emit("change", this.snapshot(meetingId));
    return { seat, endpoint };
  }

  heartbeat(endpointId) {
    const endpoint = this.endpoints.get(String(endpointId));
    if (endpoint) {
      endpoint.lastSeen = this.now();
    }
    return endpoint ?? null;
  }

  unregisterEndpoint(endpointId, options = {}) {
    const id = String(endpointId);
    const endpoint = this.endpoints.get(id);
    if (!endpoint) {
      return null;
    }

    this.endpoints.delete(id);
    const seats = this.meetings.get(endpoint.meetingId);
    const seat = seats?.get(endpoint.userId);
    if (seat) {
      seat.endpoints.delete(id);
      seat.updatedAt = this.now();
    }

    const graceMs = Number(options.graceMs ?? this.graceMs);
    if (seat && seat.endpoints.size === 0 && seat.status === "active" && graceMs > 0) {
      seat.graceUntil = this.now() + graceMs;
      const key = this._timerKey(endpoint.meetingId, endpoint.userId);
      this._cancelGrace(endpoint.meetingId, endpoint.userId);
      const timer = setTimeout(() => {
        this.graceTimers.delete(key);
        const currentSeats = this.meetings.get(endpoint.meetingId);
        const currentSeat = currentSeats?.get(endpoint.userId);
        if (currentSeat && currentSeat.endpoints.size === 0) {
          currentSeats.delete(endpoint.userId);
          this.emit("seat-expired", { meetingId: endpoint.meetingId, userId: endpoint.userId });
          this.emit("change", this.snapshot(endpoint.meetingId));
        }
      }, graceMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      this.graceTimers.set(key, timer);
    } else if (seat && seat.endpoints.size === 0 && graceMs === 0) {
      seats.delete(endpoint.userId);
    }

    this.emit("change", this.snapshot(endpoint.meetingId));
    return endpoint;
  }

  removeSeat(meetingId, userId, reason = "host-removed") {
    const normalizedMeeting = String(meetingId);
    const normalizedUser = String(userId);
    const seats = this.meetings.get(normalizedMeeting);
    const seat = seats?.get(normalizedUser);
    if (!seat) {
      return null;
    }

    this._cancelGrace(normalizedMeeting, normalizedUser);
    seat.status = "removed";
    seat.removedAt = this.now();
    seat.removedReason = String(reason);
    seat.graceUntil = null;
    seat.updatedAt = this.now();

    const endpoints = [...seat.endpoints.values()].map((endpoint) => ({ ...endpoint }));
    for (const endpoint of endpoints) {
      this.endpoints.delete(endpoint.endpointId);
    }
    seat.endpoints.clear();

    this.emit("seat-removed", {
      meetingId: normalizedMeeting,
      userId: normalizedUser,
      reason: seat.removedReason,
      endpoints,
    });
    this.emit("change", this.snapshot(normalizedMeeting));
    return { seat, endpoints };
  }

  restoreSeat(meetingId, userId) {
    const seat = this.meetings.get(String(meetingId))?.get(String(userId));
    if (!seat) {
      return null;
    }
    seat.status = "active";
    seat.removedAt = null;
    seat.removedReason = null;
    seat.updatedAt = this.now();
    this.emit("change", this.snapshot(meetingId));
    return seat;
  }

  countSeats(meetingId = "meeting-default", options = {}) {
    const includeGrace = options.includeGrace ?? true;
    const seats = this.meetings.get(String(meetingId));
    if (!seats) {
      return 0;
    }
    let count = 0;
    for (const seat of seats.values()) {
      if (seat.status !== "active") {
        continue;
      }
      if (!includeGrace && seat.endpoints.size === 0 && seat.graceUntil) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  countEndpoints(meetingId = "meeting-default") {
    let count = 0;
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.meetingId === String(meetingId)) {
        count += 1;
      }
    }
    return count;
  }

  snapshot(meetingId = "meeting-default") {
    const normalizedMeeting = String(meetingId);
    const seats = this.meetings.get(normalizedMeeting);
    const seatList = [];
    const surfaceCounts = {};

    if (seats) {
      for (const seat of seats.values()) {
        const surfaces = [...new Set([...seat.endpoints.values()].map((endpoint) => endpoint.surface))];
        for (const surface of surfaces) {
          surfaceCounts[surface] = (surfaceCounts[surface] ?? 0) + 1;
        }
        seatList.push({
          userId: seat.userId,
          displayName: seat.displayName,
          status: seat.status,
          endpointCount: seat.endpoints.size,
          tabIds: [...seat.endpoints.values()].map((endpoint) => endpoint.tabId),
          surfaces,
          graceUntil: seat.graceUntil,
          removedReason: seat.removedReason,
        });
      }
    }

    return {
      meetingId: normalizedMeeting,
      seatCount: this.countSeats(normalizedMeeting),
      activeSeatCount: this.countSeats(normalizedMeeting, { includeGrace: false }),
      endpointCount: this.countEndpoints(normalizedMeeting),
      surfaceCounts,
      seats: seatList,
    };
  }

  rollCall(meetingId = "meeting-default") {
    return this.snapshot(meetingId);
  }

  close() {
    for (const timer of this.graceTimers.values()) {
      clearTimeout(timer);
    }
    this.graceTimers.clear();
    this.listeners.clear();
    this.endpoints.clear();
    this.meetings.clear();
  }
}
