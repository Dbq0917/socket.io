import { createId } from "./events.mjs";

export class AckLedger {
  constructor(options = {}) {
    this.requests = new Map();
    this.now = options.now ?? (() => Date.now());
  }

  createRequest(input) {
    const requestId = String(input.requestId ?? createId("ack-request"));
    if (this.requests.has(requestId)) {
      return this.requests.get(requestId);
    }
    const userIds = [...new Set((input.userIds ?? []).map(String))];
    const deliveries = new Map();
    for (const userId of userIds) {
      deliveries.set(userId, {
        requestId,
        userId,
        deliveryId: `${requestId}:${userId}`,
        state: "pending",
        attempt: 0,
        frames: 0,
        sentAt: null,
        ackId: null,
        ackedAt: null,
      });
    }
    const request = {
      requestId,
      boardId: String(input.boardId ?? "board-main"),
      payload: input.payload ?? {},
      userIds,
      deliveries,
      createdAt: this.now(),
      settledAt: null,
      duplicateAcks: 0,
    };
    this.requests.set(requestId, request);
    return request;
  }

  getRequest(requestId) {
    return this.requests.get(String(requestId)) ?? null;
  }

  markSent(requestId, userId, frameCount = 1) {
    const delivery = this.getRequest(requestId)?.deliveries.get(String(userId));
    if (!delivery) {
      return null;
    }
    delivery.attempt += 1;
    delivery.frames += frameCount;
    delivery.sentAt = this.now();
    if (delivery.state === "pending") {
      delivery.state = "sent";
    }
    return delivery;
  }

  recordAck(requestId, ack) {
    const request = this.getRequest(requestId);
    if (!request) {
      return { accepted: false, unknownRequest: true, complete: false };
    }
    const userId = String(ack.userId ?? "");
    const delivery = request.deliveries.get(userId);
    if (!delivery) {
      return { accepted: false, unknownRecipient: true, complete: this.isComplete(requestId) };
    }

    const ackId = String(ack.ackId ?? createId("ack"));
    if (delivery.state === "acked") {
      request.duplicateAcks += 1;
      return {
        accepted: true,
        duplicate: true,
        ackId: delivery.ackId,
        complete: this.isComplete(requestId),
        ackedCount: this.ackedCount(requestId),
        recipientCount: request.userIds.length,
      };
    }

    delivery.state = "acked";
    delivery.ackId = ackId;
    delivery.ackedAt = this.now();
    if (ack.endpointId) {
      delivery.endpointId = String(ack.endpointId);
    }
    const complete = this.isComplete(requestId);
    if (complete) {
      request.settledAt = this.now();
    }
    return {
      accepted: true,
      duplicate: false,
      complete,
      ackedCount: this.ackedCount(requestId),
      recipientCount: request.userIds.length,
    };
  }

  pendingUserIds(requestId) {
    const request = this.getRequest(requestId);
    if (!request) {
      return [];
    }
    return request.userIds.filter((userId) => request.deliveries.get(userId)?.state !== "acked");
  }

  ackedCount(requestId) {
    const request = this.getRequest(requestId);
    if (!request) {
      return 0;
    }
    return request.userIds.filter((userId) => request.deliveries.get(userId)?.state === "acked").length;
  }

  isComplete(requestId) {
    const request = this.getRequest(requestId);
    if (!request) {
      return false;
    }
    return request.userIds.length > 0 && this.pendingUserIds(requestId).length === 0;
  }

  snapshot(requestId) {
    const request = this.getRequest(requestId);
    if (!request) {
      return null;
    }
    return {
      requestId: request.requestId,
      boardId: request.boardId,
      createdAt: request.createdAt,
      settledAt: request.settledAt,
      complete: this.isComplete(requestId),
      ackedCount: this.ackedCount(requestId),
      recipientCount: request.userIds.length,
      duplicateAcks: request.duplicateAcks,
      deliveries: request.userIds.map((userId) => ({ ...request.deliveries.get(userId) })),
    };
  }
}
