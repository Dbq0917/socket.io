export const SEAT_EVENTS = Object.freeze({
  HELLO: "seat:hello",
  SYNC: "seat:sync",
  SYNC_END: "seat:sync:end",
  SYNC_ERROR: "seat:sync:error",
  MESSAGE: "seat:message",
  ACK: "seat:ack",
  READ: "seat:read",
  UNREAD: "seat:unread",
  PRESENCE: "seat:presence",
});

export function messageEnvelope(record) {
  return {
    messageId: record.messageId,
    agentId: record.agentId,
    seq: record.seq,
    roomId: record.roomId ?? `seat:${record.agentId}`,
    createdAt: record.createdAt,
    payload: record.payload,
  };
}
