export const BOARD_EVENTS = Object.freeze({
  JOIN: "board:join",
  SNAPSHOT: "board:snapshot",
  HISTORY_END: "board:history-end",
  SEAT_SNAPSHOT: "board:seats",
  SEAT_REMOVED: "board:seat-removed",
  KICK: "board:kick",
  ROUND: "board:round",
  OPERATION: "board:operation",
  CURSOR: "board:cursor",
  NOTIFICATION: "board:notification",
  NOTIFICATION_UNREAD: "board:notification-unread",
  NOTIFICATION_READ: "board:notification-read",
  REQUEST: "board:request",
  REQUEST_RETRY: "board:request-retry",
  ACK: "board:ack",
  REQUEST_SETTLED: "board:request-settled",
  EXPORT_REQUEST: "board:export-request",
  EXPORT_RESULT: "board:export-result",
  ERROR: "board:error",
});

export const SURFACES = Object.freeze({
  CHAT: "chat",
  BOARD: "board",
  SCREEN: "screen",
});

export const OPERATION_KINDS = Object.freeze({
  STROKE: "stroke",
  ERASE: "erase",
  CLEAR: "clear",
});

export function createId(prefix = "id") {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  const randomPart = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${Date.now().toString(36)}${randomPart.slice(0, 16)}`;
}

export function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
