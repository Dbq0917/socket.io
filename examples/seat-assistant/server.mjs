import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { Server } from "socket.io";
import { SeatHub, FileHistoryStore, attachSeatAssistant, SEAT_EVENTS } from "./lib/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? "0.0.0.0";
const historyRoot = path.join(__dirname, ".history");

const history = new FileHistoryStore({
  root: historyRoot,
  maxOpenFds: Number(process.env.SEAT_FD_LIMIT ?? 256),
});
const hub = new SeatHub({
  history,
  presenceGraceMs: Number(process.env.PRESENCE_GRACE_MS ?? 1500),
});

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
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
      if (size > 16 * 1024 * 1024) {
        reject(new Error("request body too large"));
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

const httpServer = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (request.method === "POST" && url.pathname === "/publish") {
    try {
      const body = await readJsonBody(request);
      const agentId = String(body.agentId ?? "seat-1");
      const payload = body.payloadBase64
        ? Buffer.from(String(body.payloadBase64), "base64")
        : Buffer.from(String(body.text ?? ""), "utf8");
      const message = hub.publish({ agentId, payload });
      sendJson(response, 202, {
        ok: true,
        message: {
          messageId: message.messageId,
          agentId: message.agentId,
          seq: message.seq,
          roomId: message.roomId,
          createdAt: message.createdAt,
          payloadBytes: message.payload.length,
        },
      });
    } catch (error) {
      sendJson(response, 400, { ok: false, error: error.message });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/state") {
    const agentId = String(url.searchParams.get("agent") ?? "seat-1");
    sendJson(response, 200, {
      agentId,
      latestSeq: history.latestSeq(agentId),
      presence: hub.presenceSnapshot(agentId),
      history: history.stats(),
    });
    return;
  }

  if (url.pathname === "/favicon.ico") {
    response.writeHead(204);
    response.end();
    return;
  }

  let filePath = null;
  if (url.pathname === "/" || url.pathname === "/index.html") {
    filePath = path.join(__dirname, "public", "index.html");
  } else if (url.pathname.startsWith("/seat-lib/")) {
    const requested = path.normalize(path.join(__dirname, "lib", url.pathname.slice("/seat-lib/".length)));
    if (requested.startsWith(path.join(__dirname, "lib") + path.sep)) {
      filePath = requested;
    }
  }

  if (!filePath) {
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
});

const io = new Server(httpServer, {
  maxHttpBufferSize: 16 * 1024 * 1024,
});
attachSeatAssistant(io, hub);

httpServer.listen(port, host, () => {
  console.log(`seat assistant demo: http://localhost:${port}/?agent=seat-1`);
  console.log(`open the same URL in three tabs, then POST /publish {"agentId":"seat-1","text":"hello"}`);
});

function shutdown() {
  io.close();
  httpServer.close(() => {
    hub.close();
    history.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

export { hub, history, io, httpServer, SEAT_EVENTS };
