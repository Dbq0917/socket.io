import assert from "node:assert/strict";

process.env.PORT ??= "0";
const serverModule = await import("./server.mjs");
const { httpServer, boardId } = serverModule;

await new Promise((resolve, reject) => {
  if (httpServer.listening) {
    resolve();
    return;
  }
  httpServer.once("listening", resolve);
  httpServer.once("error", reject);
});

const port = httpServer.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

async function requestJson(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON responses are asserted by callers that need raw text.
  }
  return { status: response.status, text, json };
}

try {
  const home = await fetch(`${baseUrl}/`);
  const homeText = await home.text();
  assert.equal(home.status, 200);
  assert.match(homeText, /<canvas id="board-canvas"/);
  assert.match(homeText, /\/app\.js/);

  const appScript = await fetch(`${baseUrl}/app.js`);
  const appText = await appScript.text();
  assert.equal(appScript.status, 200);
  assert.match(appText, /BoardClientState/);
  assert.match(appText, /\/board-lib\/client-board-state\.mjs/);

  const clientModule = await fetch(`${baseUrl}/board-lib/client-board-state.mjs`);
  assert.equal(clientModule.status, 200);
  assert.match(clientModule.headers.get("content-type"), /javascript/);

  const state = await requestJson(`/api/state?boardId=${encodeURIComponent(boardId)}`);
  assert.equal(state.status, 200);
  assert.equal(state.json.boardId, boardId);
  assert.equal(state.json.seats.seatCount, 0);

  const exportResult = await requestJson("/api/export", {
    method: "POST",
    body: JSON.stringify({ boardId, notes: ["HTTP 导出检查"] }),
  });
  assert.equal(exportResult.status, 200);
  assert.equal(exportResult.json.ok, true);
  assert.match(exportResult.json.export.svg, /<svg/);
  assert.match(exportResult.json.export.markdown, /协同画板纪要/);
  assert.ok(exportResult.json.export.projection.padding >= 32);

  const missingKick = await requestJson("/api/kick-seat", {
    method: "POST",
    body: JSON.stringify({ meetingId: "meeting-night", userId: "nobody" }),
  });
  assert.equal(missingKick.status, 404);
  assert.equal(missingKick.json.ok, false);

  const missingRestore = await requestJson("/api/restore-seat", {
    method: "POST",
    body: JSON.stringify({ meetingId: "meeting-night", userId: "nobody" }),
  });
  assert.equal(missingRestore.status, 404);

  const badPath = await fetch(`${baseUrl}/board-lib/../../package.json`);
  assert.ok([403, 404].includes(badPath.status));

  console.log(
    "HTTP E2E OK",
    JSON.stringify({ port, boardId, exportPadding: exportResult.json.export.projection.padding }),
  );
} finally {
  await new Promise((resolve) => httpServer.close(resolve));
  serverModule.hub.close();
}
