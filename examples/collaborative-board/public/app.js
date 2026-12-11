import { BoardClientState } from "/board-lib/client-board-state.mjs";
import { BOARD_EVENTS } from "/board-lib/events.mjs";
import { ReplaySession, buildReplayPlan } from "/board-lib/board-document.mjs";

const LOGICAL_WIDTH = 1920;
const LOGICAL_HEIGHT = 1080;
const STORAGE_KEY = "collaborative-board-demo-v1";

const params = new URLSearchParams(window.location.search);
const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
const meetingId = params.get("meeting") ?? saved.meetingId ?? "meeting-night";
const boardId = params.get("board") ?? saved.boardId ?? "board-night-2131";

const userIdInput = document.getElementById("user-id");
const tabIdInput = document.getElementById("tab-id");
const surfaceSelect = document.getElementById("surface-select");
const canvas = document.getElementById("board-canvas");
const context = canvas.getContext("2d");
const cursorLayer = document.getElementById("cursor-layer");
const seatCount = document.getElementById("seat-count");
const surfaceCounts = document.getElementById("surface-counts");
const seatList = document.getElementById("seat-list");
const notificationBadge = document.getElementById("notification-badge");
const flashCount = document.getElementById("flash-count");
const notificationList = document.getElementById("notification-list");
const connectionPill = document.getElementById("connection-pill");
const syncPill = document.getElementById("sync-pill");
const kickOverlay = document.getElementById("kick-overlay");
const kickReason = document.getElementById("kick-reason");
const toastStack = document.getElementById("toast-stack");
const replayBanner = document.getElementById("replay-banner");
const replayInfo = document.getElementById("replay-info");
const exportInfo = document.getElementById("export-info");
const svgDownload = document.getElementById("svg-download");
const mdDownload = document.getElementById("md-download");
const widthInput = document.getElementById("stroke-width");
const widthValue = document.getElementById("width-value");

userIdInput.value = params.get("userId") ?? saved.userId ?? "person-1";
tabIdInput.value = params.get("tabId") ?? saved.tabId ?? `tab-${crypto.randomUUID().slice(0, 8)}`;
surfaceSelect.value = params.get("surface") ?? saved.surface ?? "board";
widthValue.textContent = widthInput.value;
document.getElementById("room-label").textContent = `${meetingId} / ${boardId}`;

class BrowserFlashGate {
  claimFlash(userId, notificationId) {
    const key = `collaborative-board-flash:${userId}:${notificationId}`;
    try {
      if (window.localStorage.getItem(key)) {
        return false;
      }
      window.localStorage.setItem(key, String(Date.now()));
      return true;
    } catch {
      return true;
    }
  }
}

const state = new BoardClientState({
  userId: userIdInput.value,
  tabId: tabIdInput.value,
  surface: surfaceSelect.value,
  notificationGate: new BrowserFlashGate(),
});

let socket = null;
let tool = "pen";
let color = "#111827";
let strokeWidth = Number(widthInput.value);
let drawing = false;
let erasing = false;
let currentPoints = [];
let lastCursorSentAt = 0;
let replaySession = null;
let replayFrame = 0;
let downloadUrls = [];
const notificationViews = new Map();

function persistIdentity() {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      meetingId,
      boardId,
      userId: userIdInput.value,
      tabId: tabIdInput.value,
      surface: surfaceSelect.value,
    }),
  );
}

function showToast(title, body = "", kind = "notice") {
  const toast = document.createElement("div");
  toast.className = `toast ${kind}`;
  const titleNode = document.createElement("strong");
  titleNode.textContent = title;
  toast.appendChild(titleNode);
  if (body) {
    const bodyNode = document.createElement("div");
    bodyNode.textContent = body;
    toast.appendChild(bodyNode);
  }
  toastStack.appendChild(toast);
  window.setTimeout(() => toast.remove(), 4200);
}

function renderCanvas(strokesOverride = null) {
  context.clearRect(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);
  const strokes = strokesOverride ?? state.visibleStrokes;
  for (const stroke of strokes) {
    context.beginPath();
    context.strokeStyle = stroke.color;
    context.lineWidth = stroke.width;
    context.lineCap = "round";
    context.lineJoin = "round";
    stroke.points.forEach(([x, y], index) => {
      if (index === 0) {
        context.moveTo(x, y);
      } else {
        context.lineTo(x, y);
      }
    });
    context.stroke();
  }

  if (drawing && currentPoints.length > 0) {
    context.beginPath();
    context.strokeStyle = tool === "eraser" ? "#9ca3af" : color;
    context.lineWidth = tool === "eraser" ? 72 : strokeWidth;
    context.lineCap = "round";
    context.lineJoin = "round";
    currentPoints.forEach(([x, y], index) => {
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.stroke();
  }
}

function renderCursors() {
  cursorLayer.replaceChildren();
  for (const cursor of state.cursors.values()) {
    const marker = document.createElement("div");
    marker.className = "remote-cursor";
    marker.style.left = `${(Number(cursor.x) / LOGICAL_WIDTH) * 100}%`;
    marker.style.top = `${(Number(cursor.y) / LOGICAL_HEIGHT) * 100}%`;
    marker.style.background = cursor.color ?? "#2563eb";
    marker.textContent = cursor.userId;
    cursorLayer.appendChild(marker);
  }
}

function renderSeats() {
  const snapshot = state.seatSnapshot;
  seatCount.textContent = snapshot?.seatCount ?? 0;
  surfaceCounts.textContent = snapshot?.surfaceCounts
    ? Object.entries(snapshot.surfaceCounts).map(([surface, count]) => `${surface}=${count}`).join(" ")
    : "";
  seatList.replaceChildren();
  for (const seat of snapshot?.seats ?? []) {
    const item = document.createElement("li");
    const head = document.createElement("div");
    head.className = "seat-head";
    const name = document.createElement("span");
    name.textContent = `${seat.displayName} (${seat.userId})`;
    const status = document.createElement("span");
    status.textContent = seat.status === "removed" ? "已移除" : "在会";
    status.className = seat.status === "removed" ? "removed-tag" : "";
    head.append(name, status);
    const meta = document.createElement("div");
    meta.className = "seat-meta";
    meta.textContent = `端点 ${seat.endpointCount} · 表面 ${seat.surfaces.join("/")} · 窗口 ${seat.tabIds.join(", ")}`;
    item.append(head, meta);
    seatList.appendChild(item);
  }
}

function renderBadge() {
  notificationBadge.textContent = state.unreadNotifications;
  flashCount.textContent = `闪 ${state.notificationFlashes}`;
}

function renderNotificationList() {
  notificationList.replaceChildren();
  for (const notification of [...notificationViews.values()].reverse().slice(0, 20)) {
    const item = document.createElement("li");
    const title = document.createElement("div");
    title.className = "notice-title";
    title.textContent = notification.title;
    const meta = document.createElement("div");
    meta.className = "notice-meta";
    meta.textContent = `${notification.notificationId.slice(0, 18)} · unread ${notification.unreadCount}`;
    item.append(title, meta);
    notificationList.appendChild(item);
  }
}

function updateStatus() {
  syncPill.textContent = `sync ${state.syncState} · seq ${state.latestSeq}`;
  if (state.kicked) {
    connectionPill.textContent = "已被移除";
    connectionPill.style.background = "rgba(220,38,38,.9)";
  } else if (socket?.connected) {
    connectionPill.textContent = "已连接";
    connectionPill.style.background = "rgba(22,163,74,.9)";
  } else {
    connectionPill.textContent = "连接中…";
    connectionPill.style.background = "rgba(255,255,255,.1)";
  }
}

function showKick(payload) {
  kickReason.textContent = `原因：${payload.reason ?? "host-removed"}。同一 userId 的聊天侧栏、画板和其他窗口都会收到同一事件。`;
  kickOverlay.classList.remove("hidden");
}

function handleServerEvent(event, payload) {
  const result = state.handleEvent(event, payload);
  if (event === BOARD_EVENTS.NOTIFICATION) {
    notificationViews.set(payload.notificationId, payload);
    if (result.flashed) {
      showToast(payload.title ?? "画板通知", payload.body ?? "", "notice");
    }
  }
  if (event === BOARD_EVENTS.KICK || event === BOARD_EVENTS.SEAT_REMOVED) {
    showKick(payload);
    showToast("席位被移除", payload.reason ?? "所有屏幕已同步", "kick");
  }
  if (event === BOARD_EVENTS.REQUEST || event === BOARD_EVENTS.REQUEST_RETRY) {
    socket.emit(result.ack.event, result.ack.payload);
  }
  renderSeats();
  renderBadge();
  renderNotificationList();
  renderCanvas();
  renderCursors();
  updateStatus();
}

function connectSocket() {
  persistIdentity();
  state.userId = userIdInput.value.trim() || "person-1";
  state.displayName = state.userId;
  state.tabId = tabIdInput.value.trim() || `tab-${crypto.randomUUID().slice(0, 8)}`;
  state.surface = surfaceSelect.value;
  state.notifications.userId = state.userId;

  if (socket) {
    socket.removeAllListeners();
    socket.close();
  }
  kickOverlay.classList.add("hidden");
  state.kicked = false;
  state.screenState = "live";

  socket = window.io({
    path: "/socket.io",
    transports: ["websocket", "polling"],
    auth: {
      meetingId,
      boardId,
      userId: state.userId,
      displayName: state.userId,
      tabId: state.tabId,
      surface: state.surface,
      deviceId: state.tabId,
    },
  });

  socket.on("connect", () => {
    updateStatus();
    state.beginSync();
    socket.emit(BOARD_EVENTS.JOIN, { boardId, lastSeq: state.latestSeq });
  });
  socket.on("disconnect", () => updateStatus());
  for (const eventName of Object.values(BOARD_EVENTS)) {
    socket.on(eventName, (payload) => handleServerEvent(eventName, payload ?? {}));
  }
}

function pointerPosition(event) {
  const rect = canvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * LOGICAL_WIDTH;
  const y = ((event.clientY - rect.top) / rect.height) * LOGICAL_HEIGHT;
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

function emitCursor(position) {
  const now = performance.now();
  if (now - lastCursorSentAt < 33) return;
  lastCursorSentAt = now;
  socket?.emit(BOARD_EVENTS.CURSOR, {
    x: position[0],
    y: position[1],
    color,
    tabId: state.tabId,
  });
}

function commitStroke() {
  if (currentPoints.length === 0) return;
  const operation = {
    id: `stroke_${crypto.randomUUID()}`,
    kind: "stroke",
    boardId,
    userId: state.userId,
    author: state.userId,
    ts: Date.now(),
    points: currentPoints,
    color,
    width: strokeWidth,
    tool: "pen",
  };
  state.applyOperation(operation);
  socket?.emit(BOARD_EVENTS.OPERATION, operation);
  currentPoints = [];
  renderCanvas();
}

function sendEraseAt(position) {
  const operation = {
    id: `erase_${crypto.randomUUID()}`,
    kind: "erase",
    boardId,
    userId: state.userId,
    author: state.userId,
    ts: Date.now(),
    region: { x: position[0], y: position[1], radius: 36 },
  };
  state.applyOperation(operation);
  socket?.emit(BOARD_EVENTS.OPERATION, operation);
  renderCanvas();
}

canvas.addEventListener("pointerdown", (event) => {
  if (replaySession) return;
  canvas.setPointerCapture(event.pointerId);
  const position = pointerPosition(event);
  emitCursor(position);
  if (tool === "pen") {
    drawing = true;
    currentPoints = [position];
    renderCanvas();
  } else if (tool === "eraser") {
    erasing = true;
    currentPoints = [position];
    sendEraseAt(position);
  }
});

canvas.addEventListener("pointermove", (event) => {
  const position = pointerPosition(event);
  emitCursor(position);
  if (tool === "pen" && drawing) {
    currentPoints.push(position);
    renderCanvas();
  } else if (tool === "eraser" && erasing) {
    currentPoints.push(position);
    sendEraseAt(position);
  }
});

function finishPointer() {
  if (tool === "pen" && drawing) commitStroke();
  drawing = false;
  erasing = false;
  currentPoints = [];
  renderCanvas();
}
canvas.addEventListener("pointerup", finishPointer);
canvas.addEventListener("pointercancel", finishPointer);

document.querySelectorAll(".tool-button[data-tool]").forEach((button) => {
  button.addEventListener("click", () => {
    tool = button.dataset.tool;
    document.querySelectorAll(".tool-button[data-tool]").forEach((item) => item.classList.toggle("active", item === button));
    canvas.style.cursor = tool === "eraser" ? "cell" : tool === "cursor" ? "default" : "crosshair";
  });
});

document.querySelectorAll(".color-button").forEach((button) => {
  button.addEventListener("click", () => {
    color = button.dataset.color;
    document.querySelectorAll(".color-button").forEach((item) => item.classList.toggle("active", item === button));
  });
});

widthInput.addEventListener("input", () => {
  strokeWidth = Number(widthInput.value);
  widthValue.textContent = String(strokeWidth);
});

document.getElementById("clear-button").addEventListener("click", () => {
  const operation = {
    id: `clear_${crypto.randomUUID()}`,
    kind: "clear",
    boardId,
    userId: state.userId,
    author: state.userId,
    ts: Date.now(),
    scope: "board",
  };
  state.applyOperation(operation);
  socket?.emit(BOARD_EVENTS.OPERATION, operation);
  renderCanvas();
});

document.getElementById("reconnect-button").addEventListener("click", connectSocket);
document.getElementById("rejoin-button").addEventListener("click", async () => {
  await fetch("/api/restore-seat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ meetingId, userId: userIdInput.value }),
  }).catch(() => {});
  connectSocket();
});

document.getElementById("kick-self-button").addEventListener("click", async () => {
  await fetch("/api/kick-seat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ meetingId, userId: userIdInput.value, reason: "host-removed" }),
  });
});

document.getElementById("notify-button").addEventListener("click", async () => {
  const response = await fetch("/api/notify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      boardId,
      userIds: [userIdInput.value],
      title: `画板通知 ${new Date().toLocaleTimeString("zh-CN")}`,
      body: "同一用户的两个窗口只应闪一次，徽标按服务端未读数收敛。",
    }),
  });
  const data = await response.json();
  if (!data.ok) showToast("通知发送失败", data.error ?? "", "kick");
});

document.getElementById("read-all-button").addEventListener("click", () => {
  socket?.emit(BOARD_EVENTS.NOTIFICATION_READ, { all: true });
});

function revokeDownloadUrls() {
  for (const url of downloadUrls) URL.revokeObjectURL(url);
  downloadUrls = [];
}

document.getElementById("export-button").addEventListener("click", async () => {
  const response = await fetch("/api/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      boardId,
      notes: ["五百人单板轮次预算：中位数 <= 8ms，硬上限 <= 10.5ms。", "席位数按 userId 归并，跨聊天侧栏和画板保持一致。"],
    }),
  });
  const data = await response.json();
  if (!data.ok) {
    exportInfo.textContent = `导出失败：${data.error ?? "unknown"}`;
    return;
  }
  const exportResult = data.export;
  revokeDownloadUrls();
  const svgUrl = URL.createObjectURL(new Blob([exportResult.svg], { type: "image/svg+xml;charset=utf-8" }));
  const mdUrl = URL.createObjectURL(new Blob([exportResult.markdown], { type: "text/markdown;charset=utf-8" }));
  downloadUrls.push(svgUrl, mdUrl);
  svgDownload.href = svgUrl;
  mdDownload.href = mdUrl;
  svgDownload.classList.remove("hidden");
  mdDownload.classList.remove("hidden");
  const viewBox = exportResult.projection.viewBox;
  exportInfo.textContent =
    `可见笔迹 ${exportResult.counts.visibleStrokes}，擦除 ${exportResult.counts.deletedStrokes}；` +
    `viewBox ${viewBox.x.toFixed(1)},${viewBox.y.toFixed(1)},${viewBox.width.toFixed(1)}×${viewBox.height.toFixed(1)}，` +
    `安全边距 ${exportResult.projection.padding}。`;
  svgDownload.click();
});

document.getElementById("replay-button").addEventListener("click", () => {
  cancelAnimationFrame(replayFrame);
  const operations = [...state.operationsById.values()];
  const plan = buildReplayPlan(operations);
  replaySession = new ReplaySession(operations);
  replayBanner.classList.remove("hidden");
  replayInfo.textContent = `回放计划 ${plan.length} 帧；seq 顺序：${plan.map((frame) => frame.seq).join(" → ") || "空"}`;
  const startedAt = performance.now();
  const frameInterval = Math.max(90, Math.min(240, 2400 / Math.max(1, plan.length)));
  function animate(now) {
    const targetApplied = Math.min(
      replaySession.plan.length,
      Math.floor((now - startedAt) / frameInterval) + 1,
    );
    while (replaySession.applied < targetApplied) {
      replaySession.applyFrame(replaySession.plan[replaySession.applied]);
    }
    replayBanner.textContent = `回放对齐中 ${replaySession.applied}/${replaySession.plan.length}`;
    renderCanvas(replaySession.strokes);
    if (replaySession.applied < replaySession.plan.length) {
      replayFrame = requestAnimationFrame(animate);
    } else {
      replayBanner.textContent = "回放完成：笔迹与擦除顺序和实时归约一致";
      window.setTimeout(() => replayBanner.classList.add("hidden"), 1400);
      replaySession = null;
      renderCanvas();
    }
  }
  replayFrame = requestAnimationFrame(animate);
});

window.addEventListener("beforeunload", () => {
  cancelAnimationFrame(replayFrame);
  socket?.close();
  revokeDownloadUrls();
});

renderCanvas();
renderSeats();
renderBadge();
updateStatus();
connectSocket();
