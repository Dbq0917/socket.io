import { SEAT_EVENTS } from "./events.mjs";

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

  join(room) {
    this.socket.join(room);
  }
}

export function attachSeatAssistant(io, hub, options = {}) {
  const namespace = options.namespace ?? "/";
  const nsp = io.of(namespace);

  nsp.on("connection", (socket) => {
    const auth = socket.handshake?.auth ?? {};
    const identity = auth.seat && typeof auth.seat === "object" ? auth.seat : auth;
    hub.attachConnection(new SocketIoConnection(socket), identity);
  });

  return hub;
}

export { SEAT_EVENTS };
