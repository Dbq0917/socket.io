import { OPERATION_KINDS, createId, finiteNumber } from "./events.mjs";

export function normalizePoint(point) {
  if (!Array.isArray(point) || point.length < 2) {
    throw new Error("INVALID_STROKE_POINT");
  }
  return [finiteNumber(point[0]), finiteNumber(point[1])];
}

export function normalizeOperation(input) {
  const kind = String(input.kind ?? OPERATION_KINDS.STROKE);
  const base = {
    id: String(input.id ?? createId("op")),
    kind,
    boardId: String(input.boardId ?? "board-main"),
    userId: String(input.userId ?? "anonymous"),
    author: String(input.author ?? input.userId ?? "anonymous"),
    ts: finiteNumber(input.ts, Date.now()),
  };

  if (kind === OPERATION_KINDS.STROKE) {
    const points = Array.isArray(input.points) ? input.points.map(normalizePoint) : [];
    if (points.length === 0) {
      throw new Error("STROKE_REQUIRES_POINTS");
    }
    return {
      ...base,
      tool: String(input.tool ?? "pen"),
      color: String(input.color ?? "#111827"),
      width: Math.min(64, Math.max(0.5, finiteNumber(input.width, 3))),
      points,
    };
  }

  if (kind === OPERATION_KINDS.ERASE) {
    const targetIds = Array.isArray(input.targetIds)
      ? [...new Set(input.targetIds.map(String))]
      : [];
    const region = input.region && Number.isFinite(Number(input.region.x))
      ? {
          x: finiteNumber(input.region.x),
          y: finiteNumber(input.region.y),
          radius: Math.max(0, finiteNumber(input.region.radius, 24)),
          width: Math.max(0, finiteNumber(input.region.width, 0)),
          height: Math.max(0, finiteNumber(input.region.height, 0)),
        }
      : null;
    if (targetIds.length === 0 && !region) {
      throw new Error("ERASE_REQUIRES_TARGET_OR_REGION");
    }
    return { ...base, targetIds, region };
  }

  if (kind === OPERATION_KINDS.CLEAR) {
    return { ...base, scope: String(input.scope ?? "board") };
  }

  throw new Error(`UNKNOWN_OPERATION_KIND:${kind}`);
}

export class StrokeLog {
  constructor() {
    this.operations = [];
    this.byId = new Map();
    this.sequence = 0;
  }

  append(input) {
    const operation = normalizeOperation(input);
    const existing = this.byId.get(operation.id);
    if (existing) {
      return { operation: existing, duplicate: true };
    }
    this.sequence += 1;
    operation.seq = this.sequence;
    operation.serverTs = finiteNumber(input.serverTs, Date.now());
    this.operations.push(operation);
    this.byId.set(operation.id, operation);
    return { operation, duplicate: false };
  }

  historySince(sequence = 0) {
    const cursor = Number(sequence) || 0;
    return this.operations.filter((operation) => operation.seq > cursor);
  }

  get latestSequence() {
    return this.sequence;
  }
}

export function createDocumentState() {
  return {
    strokes: new Map(),
    deletedIds: new Set(),
    revision: 0,
  };
}

function pointInEraseRegion(point, stroke, region) {
  const [x, y] = point;
  const widthAllowance = (stroke.width ?? 2) / 2;
  if (region.radius > 0) {
    const dx = x - region.x;
    const dy = y - region.y;
    const radius = region.radius + widthAllowance;
    return dx * dx + dy * dy <= radius * radius;
  }
  if (region.width > 0 && region.height > 0) {
    return (
      x >= region.x - region.width / 2 - widthAllowance &&
      x <= region.x + region.width / 2 + widthAllowance &&
      y >= region.y - region.height / 2 - widthAllowance &&
      y <= region.y + region.height / 2 + widthAllowance
    );
  }
  return false;
}

export function applyDocumentOperation(documentState, operation) {
  documentState.revision = Math.max(documentState.revision, operation.seq ?? documentState.revision + 1);

  if (operation.kind === OPERATION_KINDS.STROKE) {
    documentState.strokes.set(operation.id, operation);
    return;
  }

  if (operation.kind === OPERATION_KINDS.CLEAR) {
    for (const strokeId of documentState.strokes.keys()) {
      documentState.deletedIds.add(strokeId);
    }
    return;
  }

  if (operation.kind !== OPERATION_KINDS.ERASE) {
    return;
  }

  for (const targetId of operation.targetIds) {
    documentState.deletedIds.add(targetId);
  }

  if (operation.region) {
    for (const stroke of documentState.strokes.values()) {
      if (documentState.deletedIds.has(stroke.id)) {
        continue;
      }
      if (stroke.points.some((point) => pointInEraseRegion(point, stroke, operation.region))) {
        documentState.deletedIds.add(stroke.id);
      }
    }
  }
}

export function reduceOperations(operations) {
  const documentState = createDocumentState();
  const ordered = [...operations].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  for (const operation of ordered) {
    applyDocumentOperation(documentState, operation);
  }
  return documentState;
}

export function visibleStrokes(documentState) {
  return [...documentState.strokes.values()].filter(
    (stroke) => !documentState.deletedIds.has(stroke.id),
  );
}

export class CursorPresence {
  constructor() {
    this.cursors = new Map();
  }

  update(cursor) {
    const key = String(cursor.endpointId ?? `${cursor.userId}:${cursor.tabId ?? "tab"}`);
    const normalized = {
      key,
      endpointId: key,
      userId: String(cursor.userId),
      tabId: String(cursor.tabId ?? key),
      color: String(cursor.color ?? "#2563eb"),
      x: finiteNumber(cursor.x),
      y: finiteNumber(cursor.y),
      updatedAt: finiteNumber(cursor.updatedAt, Date.now()),
    };
    this.cursors.set(key, normalized);
    return normalized;
  }

  snapshot() {
    return [...this.cursors.values()];
  }

  remove(endpointId) {
    return this.cursors.delete(String(endpointId));
  }
}

export function buildReplayPlan(operations) {
  const ordered = [...operations].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  const firstTimestamp = ordered[0]?.serverTs ?? ordered[0]?.ts ?? 0;
  return ordered.map((operation, index) => {
    const timestamp = operation.serverTs ?? operation.ts ?? firstTimestamp;
    return {
      index,
      seq: operation.seq ?? index + 1,
      operationId: operation.id,
      kind: operation.kind,
      atMs: Math.max(0, timestamp - firstTimestamp),
      operation,
    };
  });
}

export class ReplaySession {
  constructor(operations = []) {
    this.plan = buildReplayPlan(operations);
    this.documentState = createDocumentState();
    this.applied = 0;
  }

  applyFrame(frame) {
    applyDocumentOperation(this.documentState, frame.operation);
    this.applied += 1;
    return frame.operation;
  }

  playThrough(atMs = Number.POSITIVE_INFINITY) {
    const applied = [];
    while (this.applied < this.plan.length && this.plan[this.applied].atMs <= atMs) {
      applied.push(this.applyFrame(this.plan[this.applied]));
    }
    return applied;
  }

  playAll() {
    return this.playThrough();
  }

  get strokes() {
    return visibleStrokes(this.documentState);
  }
}

export function strokeBounds(stroke) {
  const halfWidth = (stroke.width ?? 2) / 2;
  const xs = stroke.points.map((point) => point[0]);
  const ys = stroke.points.map((point) => point[1]);
  return {
    minX: Math.min(...xs) - halfWidth,
    minY: Math.min(...ys) - halfWidth,
    maxX: Math.max(...xs) + halfWidth,
    maxY: Math.max(...ys) + halfWidth,
  };
}

export function computeContentBounds(strokes) {
  if (strokes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  const bounds = strokes.map(strokeBounds);
  const minX = Math.min(...bounds.map((item) => item.minX));
  const minY = Math.min(...bounds.map((item) => item.minY));
  const maxX = Math.max(...bounds.map((item) => item.maxX));
  const maxY = Math.max(...bounds.map((item) => item.maxY));
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function buildExportProjection(strokes, options = {}) {
  const padding = Math.max(0, finiteNumber(options.padding, 32));
  const content = computeContentBounds(strokes);
  const viewBox = {
    x: content.minX - padding,
    y: content.minY - padding,
    width: Math.max(1, content.width + padding * 2),
    height: Math.max(1, content.height + padding * 2),
  };
  return { content, padding, viewBox, width: viewBox.width, height: viewBox.height };
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function pathFromPoints(points) {
  return points.map((point, index) => `${index === 0 ? "M" : "L"}${point[0].toFixed(2)} ${point[1].toFixed(2)}`).join(" ");
}

export function renderBoardSvg(strokes, options = {}) {
  const projection = buildExportProjection(strokes, options);
  const { viewBox } = projection;
  const paths = strokes
    .map((stroke) => {
      const d = pathFromPoints(stroke.points);
      return `<path d="${d}" fill="none" stroke="${escapeXml(stroke.color ?? "#111827")}" stroke-width="${stroke.width ?? 3}" stroke-linecap="round" stroke-linejoin="round"/>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox.x.toFixed(2)} ${viewBox.y.toFixed(2)} ${viewBox.width.toFixed(2)} ${viewBox.height.toFixed(2)}" width="${Math.ceil(viewBox.width)}" height="${Math.ceil(viewBox.height)}">\n${paths}\n</svg>\n`;
}

export function buildMinutesMarkdown(input) {
  const lines = [
    `# 协同画板纪要：${input.boardName ?? input.boardId ?? "board"}`,
    "",
    `- 会议：${input.meetingId ?? "meeting-default"}`,
    `- 导出时间：${new Date(input.exportedAt ?? Date.now()).toISOString()}`,
    `- 规范席位数：${input.seatCount ?? 0}`,
    `- 在线端点：${input.endpointCount ?? 0}`,
    `- 持久笔迹操作：${input.operationCount ?? 0}`,
    `- 可见笔迹：${input.visibleStrokeCount ?? 0}`,
    `- 已擦除笔迹：${input.deletedStrokeCount ?? 0}`,
    `- 通知去重后：${input.notificationCount ?? 0}`,
    `- 应答收齐：${input.ackedCount ?? 0}/${input.recipientCount ?? 0}`,
    "",
    "## 画板范围",
    "",
    `viewBox: ${input.projection?.viewBox ? `${input.projection.viewBox.x},${input.projection.viewBox.y},${input.projection.viewBox.width},${input.projection.viewBox.height}` : "empty"}`,
    `padding: ${input.projection?.padding ?? 0}`,
    "",
  ];
  if (Array.isArray(input.notes) && input.notes.length > 0) {
    lines.push("## 会议要点", "");
    for (const note of input.notes) {
      lines.push(`- ${String(note)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
