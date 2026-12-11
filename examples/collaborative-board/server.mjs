import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Server as SocketIoServer } from "socket.io";
import { BoardHub, BOARD_EVENTS } from "./lib/index.mjs";
import { attachCollaborativeBoard } from "./lib/socketio-binding.mjs";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4180);
const host = process.env.HOST ?? "0.0.0.0";
const meetingId = process.env.BOARD_MEETING_ID ?? "meeting-night";
const boardId = process.env.BOARD_ID ?? "board-night-2131";
const boardName = process.env.BOARD_NAME ?? "协同画板";

const hub = new BoardHub({ presenceGraceMs: Number(process.env.PRESENCE_GRACE_MS ?? 0) });
hub.createBoard({ boardId, meetingId, name: boardName });

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error("REQUEST_BODY_TOO_LARGE"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function serveStatic(request, response, url) {
  let requestedPath = url.pathname;
  if (requestedPath === "/") {
    requestedPath = "/index.html";
  }
  const filePath = path.normalize(path.join(currentDirectory, "public", requestedPath));
  const publicRoot = path.join(currentDirectory, "public");
  if (!filePath.startsWith(publicRoot + path.sep)) {
    response.writeHead(403);
    response.end("forbidden");
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
      return;
    }
    response.writeHead(200, {
      "content-type": mimeTypes[path.extname(filePath)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    response.end(content);
  });
}

const httpServer = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  try {
    if (request.method === "GET" && url.pathname === "/api/state") {
      const requestedBoard = String(url.searchParams.get("boardId") ?? boardId);
      sendJson(response, 200, hub.boardState(requestedBoard));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/notify") {
      const body = await readJsonBody(request);
      const result = hub.publishNotification({
        boardId: String(body.boardId ?? boardId),
        userIds: body.userIds ?? [String(body.userId ?? "host")],
        notificationId: body.notificationId,
        title: body.title ?? "画板通知",
        body: body.body ?? "",
      });
      sendJson(response, 202, { ok: true, ...result });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/request-ack") {
      const body = await readJsonBody(request);
      const snapshot = hub.requestAcknowledgement({
        boardId: String(body.boardId ?? boardId),
        userIds: body.userIds,
        requestId: body.requestId,
        payload: body.payload ?? { source: "http" },
      });
      sendJson(response, 202, { ok: true, request: snapshot });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/retry-ack") {
      const body = await readJsonBody(request);
      const result = hub.retryPendingAcknowledgement(String(body.requestId));
      sendJson(response, 202, { ok: true, ...result });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/kick-seat") {
      const body = await readJsonBody(request);
      const result = hub.removeSeat(
        String(body.meetingId ?? meetingId),
        String(body.userId),
        String(body.reason ?? "host-removed"),
      );
      sendJson(response, result ? 200 : 404, { ok: Boolean(result), result });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/restore-seat") {
      const body = await readJsonBody(request);
      const result = hub.restoreSeat(String(body.meetingId ?? meetingId), String(body.userId));
      sendJson(response, result ? 200 : 404, { ok: Boolean(result), result });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/export") {
      const body = await readJsonBody(request);
      const result = hub.exportBoard(String(body.boardId ?? boardId), { notes: body.notes });
      sendJson(response, 200, { ok: true, export: result });
      return;
    }

    if (url.pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (url.pathname.startsWith("/board-lib/")) {
      const requestedPath = path.normalize(
        path.join(currentDirectory, "lib", url.pathname.slice("/board-lib/".length)),
      );
      const libRoot = path.join(currentDirectory, "lib");
      if (!requestedPath.startsWith(libRoot + path.sep)) {
        response.writeHead(403);
        response.end("forbidden");
        return;
      }
      fs.readFile(requestedPath, (error, content) => {
        if (error) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          response.end("not found");
          return;
        }
        response.writeHead(200, {
          "content-type": mimeTypes[path.extname(requestedPath)] ?? "application/javascript",
          "cache-control": "no-store",
        });
        response.end(content);
      });
      return;
    }

    serveStatic(request, response, url);
  } catch (error) {
    sendJson(response, 400, { ok: false, error: error.message });
  }
});

const ioServer = new SocketIoServer(httpServer, {
  maxHttpBufferSize: 4 * 1024 * 1024,
});
attachCollaborativeBoard(ioServer, hub);

httpServer.listen(port, host, () => {
  console.log(`collaborative board demo: http://localhost:${port}/?meeting=${meetingId}&board=${boardId}`);
  console.log(`events: ${Object.values(BOARD_EVENTS).join(", ")}`);
});

function shutdown() {
  ioServer.close();
  httpServer.close(() => {
    hub.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

export { hub, ioServer, httpServer, boardId, meetingId };
