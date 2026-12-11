import { EventEmitter } from "node:events";

function defaultTimer(fn, ms) {
  return setTimeout(fn, ms);
}

function clearTimer(timer) {
  clearTimeout(timer);
}

export function roomForAgent(agentId) {
  return `seat:${String(agentId)}`;
}

export class PresenceRegistry extends EventEmitter {
  constructor(options = {}) {
    super();
    this.graceMs = options.graceMs ?? 1500;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? defaultTimer;
    this.clearTimer = options.clearTimer ?? clearTimer;
    this.tabs = new Map();
    this.timers = new Map();
  }

  register(input) {
    const tabId = String(input.tabId);
    const agentId = String(input.agentId);
    const roomId = input.roomId ?? roomForAgent(agentId);
    const connectionId = String(input.connectionId);
    const existing = this.tabs.get(tabId);

    this.#clearTimer(tabId);
    const record = {
      tabId,
      agentId,
      roomId,
      connectionId,
      state: "active",
      connectedAt: existing?.connectedAt ?? this.now(),
      lastSeenAt: this.now(),
      disconnectedAt: null,
      epoch: (existing?.epoch ?? 0) + 1,
    };
    this.tabs.set(tabId, record);
    this.emit("change", roomId, this.snapshot(roomId));
    return { ...record };
  }

  heartbeat(tabId) {
    const record = this.tabs.get(String(tabId));
    if (!record) {
      return null;
    }
    record.lastSeenAt = this.now();
    return { ...record };
  }

  disconnect(input) {
    const tabId = String(input.tabId);
    const record = this.tabs.get(tabId);
    if (!record) {
      return null;
    }
    if (input.connectionId && record.connectionId !== String(input.connectionId)) {
      return { ...record, stale: true };
    }

    this.#clearTimer(tabId);
    record.state = "reconnecting";
    record.disconnectedAt = this.now();

    if (this.graceMs > 0) {
      const timer = this.setTimer(() => this.#expire(tabId), this.graceMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      this.timers.set(tabId, timer);
    } else {
      this.#expire(tabId);
    }

    this.emit("change", record.roomId, this.snapshot(record.roomId));
    return { ...record };
  }

  #expire(tabId) {
    const record = this.tabs.get(tabId);
    this.#clearTimer(tabId);
    if (!record || record.state !== "reconnecting") {
      return;
    }
    this.tabs.delete(tabId);
    this.emit("change", record.roomId, this.snapshot(record.roomId));
  }

  #clearTimer(tabId) {
    const timer = this.timers.get(tabId);
    if (timer) {
      this.clearTimer(timer);
      this.timers.delete(tabId);
    }
  }

  count(roomId) {
    let count = 0;
    for (const record of this.tabs.values()) {
      if (record.roomId === roomId) {
        count += 1;
      }
    }
    return count;
  }

  snapshot(roomId) {
    const tabs = [...this.tabs.values()]
      .filter((record) => record.roomId === roomId)
      .map((record) => ({
        tabId: record.tabId,
        agentId: record.agentId,
        connectionId: record.connectionId,
        state: record.state,
        epoch: record.epoch,
        lastSeenAt: record.lastSeenAt,
        disconnectedAt: record.disconnectedAt,
      }));
    const agents = new Set(tabs.map((tab) => tab.agentId));
    return {
      roomId,
      onlineTabs: tabs.length,
      activeTabs: tabs.filter((tab) => tab.state === "active").length,
      reconnectingTabs: tabs.filter((tab) => tab.state === "reconnecting").length,
      onlineAgents: agents.size,
      tabs,
      generatedAt: this.now(),
    };
  }

  close() {
    for (const tabId of [...this.timers.keys()]) {
      this.#clearTimer(tabId);
    }
    this.tabs.clear();
    this.removeAllListeners("change");
  }
}
