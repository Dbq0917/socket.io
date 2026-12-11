export class SocketIoConnection {
  constructor(socket) {
    this.socket = socket;
    this.id = socket.id;
  }

  send(event, payload) {
    this.socket.emit(event, payload);
  }

  on(event, handler) {
    this.socket.on(event, handler);
  }

  onClose(handler) {
    this.socket.on("disconnect", (reason) => handler(reason));
  }

  close() {
    this.socket.disconnect(true);
  }
}

export function identityFromSocket(socket) {
  const auth = socket.handshake?.auth ?? {};
  const query = socket.handshake?.query ?? {};
  const value = (authValue, queryValue, fallback) =>
    authValue ?? queryValue ?? fallback;
  return {
    meetingId: value(auth.meetingId, query.meetingId, "meeting-default"),
    userId: value(auth.userId, query.userId, socket.id),
    displayName: value(auth.displayName, query.displayName, value(auth.userId, query.userId, socket.id)),
    tabId: value(auth.tabId, query.tabId, socket.id),
    surface: value(auth.surface, query.surface, "board"),
    deviceId: value(auth.deviceId, query.deviceId, value(auth.tabId, query.tabId, socket.id)),
  };
}

export function attachCollaborativeBoard(io, hub, options = {}) {
  const namespace = options.namespace ?? "/";
  const namespaceServer = io.of(namespace);
  namespaceServer.on("connection", (socket) => {
    const identity = identityFromSocket(socket);
    try {
      hub.attachConnection(new SocketIoConnection(socket), identity);
    } catch (error) {
      if (error.code === "SEAT_REMOVED") {
        socket.emit("board:error", { code: error.code, message: error.message });
        socket.disconnect(true);
        return;
      }
      throw error;
    }

    if (options.autoJoinBoardId || identity.boardId) {
      socket.emit("board:join", { boardId: options.autoJoinBoardId ?? identity.boardId });
    }
  });
  return namespaceServer;
}
