import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const FRAME_MAGIC = 0x5341;
export const FRAME_VERSION = 1;
export const FRAME_HEADER_SIZE = 28;

function toBuffer(payload) {
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (typeof payload === "string") {
    return Buffer.from(payload, "utf8");
  }
  throw new TypeError("message payload must be a Buffer, Uint8Array, or string");
}

export function encodeFrame(record) {
  const payload = toBuffer(record.payload);
  if (payload.length > 0xffffffff) {
    throw new RangeError("message payload is too large");
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_SIZE + payload.length);
  frame.writeUInt16LE(FRAME_MAGIC, 0);
  frame.writeUInt8(FRAME_VERSION, 2);
  frame.writeUInt8(0, 3);
  frame.writeUInt32LE(record.seq >>> 0, 4);
  frame.writeUInt32LE(payload.length, 8);
  frame.writeBigUInt64LE(BigInt(record.createdAt ?? Date.now()), 12);
  frame.writeUInt32LE(0, 20);
  frame.writeUInt32LE(0, 24);
  payload.copy(frame, FRAME_HEADER_SIZE);
  return frame;
}

export function decodeFrame(buffer, offset = 0) {
  if (buffer.length - offset < FRAME_HEADER_SIZE) {
    throw new RangeError("truncated seat history frame header");
  }
  const magic = buffer.readUInt16LE(offset);
  if (magic !== FRAME_MAGIC) {
    throw new Error(`invalid seat history frame magic: 0x${magic.toString(16)}`);
  }
  const version = buffer.readUInt8(offset + 2);
  if (version !== FRAME_VERSION) {
    throw new Error(`unsupported seat history frame version: ${version}`);
  }
  const seq = buffer.readUInt32LE(offset + 4);
  const payloadLength = buffer.readUInt32LE(offset + 8);
  const createdAt = Number(buffer.readBigUInt64LE(offset + 12));
  const frameLength = FRAME_HEADER_SIZE + payloadLength;
  if (offset + frameLength > buffer.length) {
    throw new RangeError("truncated seat history frame payload");
  }
  return {
    seq,
    createdAt,
    payload: buffer.subarray(offset + FRAME_HEADER_SIZE, offset + frameLength),
    frameLength,
  };
}

export class MemoryHistoryStore {
  constructor() {
    this.recordsByAgent = new Map();
    this.seqByAgent = new Map();
  }

  append(agentId, input) {
    const seq = (this.seqByAgent.get(agentId) ?? 0) + 1;
    this.seqByAgent.set(agentId, seq);
    const record = {
      agentId,
      seq,
      messageId: `${agentId}:${seq}`,
      createdAt: input.createdAt ?? Date.now(),
      payload: toBuffer(input.payload),
    };
    let records = this.recordsByAgent.get(agentId);
    if (!records) {
      records = [];
      this.recordsByAgent.set(agentId, records);
    }
    records.push(record);
    return record;
  }

  readAfter(agentId, afterSeq = 0) {
    const records = this.recordsByAgent.get(agentId) ?? [];
    return records.filter((record) => record.seq > afterSeq);
  }

  latestSeq(agentId) {
    return this.seqByAgent.get(agentId) ?? 0;
  }

  stats() {
    let messages = 0;
    let payloadBytes = 0;
    for (const records of this.recordsByAgent.values()) {
      messages += records.length;
      for (const record of records) {
        payloadBytes += record.payload.length;
      }
    }
    return {
      kind: "memory",
      agents: this.recordsByAgent.size,
      messages,
      payloadBytes,
      payloadRetainedBytes: payloadBytes,
      openFds: 0,
    };
  }

  deleteAgent(agentId) {
    this.recordsByAgent.delete(agentId);
    this.seqByAgent.delete(agentId);
  }

  close() {}
}

class BoundedFdPool {
  constructor(maxOpenFds) {
    this.maxOpenFds = maxOpenFds;
    this.fds = new Map();
  }

  acquire(agentId, filePath) {
    if (this.fds.has(agentId)) {
      const fd = this.fds.get(agentId);
      this.fds.delete(agentId);
      this.fds.set(agentId, fd);
      return fd;
    }
    const fd = fs.openSync(filePath, "a");
    this.fds.set(agentId, fd);
    while (this.fds.size > this.maxOpenFds) {
      const oldestAgentId = this.fds.keys().next().value;
      if (oldestAgentId === undefined) {
        break;
      }
      const oldestFd = this.fds.get(oldestAgentId);
      this.fds.delete(oldestAgentId);
      fs.closeSync(oldestFd);
    }
    return fd;
  }

  close(agentId) {
    const fd = this.fds.get(agentId);
    if (fd !== undefined) {
      this.fds.delete(agentId);
      fs.closeSync(fd);
    }
  }

  closeAll() {
    for (const fd of this.fds.values()) {
      fs.closeSync(fd);
    }
    this.fds.clear();
  }

  get size() {
    return this.fds.size;
  }
}

function safeAgentSegment(agentId) {
  const text = String(agentId);
  if (/^[A-Za-z0-9_.-]{1,128}$/.test(text)) {
    return text;
  }
  return crypto.createHash("sha1").update(text).digest("hex");
}

export class FileHistoryStore {
  constructor(options = {}) {
    if (!options.root) {
      throw new TypeError("FileHistoryStore requires a root directory");
    }
    this.root = path.resolve(options.root);
    fs.mkdirSync(this.root, { recursive: true });
    this.maxOpenFds = options.maxOpenFds ?? 256;
    this.fdPool = new BoundedFdPool(this.maxOpenFds);
    this.agents = new Map();
    this.totalPayloadBytes = 0;
  }

  #state(agentId) {
    let state = this.agents.get(agentId);
    if (!state) {
      const segment = safeAgentSegment(agentId);
      state = {
        agentId,
        segment,
        filePath: path.join(this.root, `${segment}.log`),
        seq: 0,
        payloadBytes: 0,
        messages: 0,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  append(agentId, input) {
    const state = this.#state(agentId);
    state.seq += 1;
    const createdAt = input.createdAt ?? Date.now();
    const frame = encodeFrame({
      seq: state.seq,
      payload: input.payload,
      createdAt,
    });
    const payloadLength = frame.length - FRAME_HEADER_SIZE;
    const fd = this.fdPool.acquire(agentId, state.filePath);
    fs.writeSync(fd, frame);
    state.messages += 1;
    state.payloadBytes += payloadLength;
    this.totalPayloadBytes += payloadLength;
    return {
      agentId,
      seq: state.seq,
      messageId: `${agentId}:${state.seq}`,
      createdAt,
      payload: toBuffer(input.payload),
    };
  }

  readAfter(agentId, afterSeq = 0) {
    const state = this.agents.get(agentId) ?? this.#state(agentId);
    if (!fs.existsSync(state.filePath)) {
      return [];
    }
    const buffer = fs.readFileSync(state.filePath);
    const records = [];
    let offset = 0;
    while (offset < buffer.length) {
      const frame = decodeFrame(buffer, offset);
      if (frame.seq > afterSeq) {
        records.push({
          agentId,
          seq: frame.seq,
          messageId: `${agentId}:${frame.seq}`,
          createdAt: frame.createdAt,
          payload: frame.payload,
        });
      }
      offset += frame.frameLength;
    }
    return records;
  }

  latestSeq(agentId) {
    return this.agents.get(agentId)?.seq ?? 0;
  }

  stats() {
    return {
      kind: "file",
      root: this.root,
      agents: this.agents.size,
      messages: [...this.agents.values()].reduce((sum, state) => sum + state.messages, 0),
      payloadBytes: this.totalPayloadBytes,
      payloadRetainedBytes: 0,
      openFds: this.fdPool.size,
      maxOpenFds: this.maxOpenFds,
    };
  }

  deleteAgent(agentId) {
    const state = this.agents.get(agentId);
    this.fdPool.close(agentId);
    if (state) {
      fs.rmSync(state.filePath, { force: true });
      this.agents.delete(agentId);
    }
  }

  close() {
    this.fdPool.closeAll();
  }
}
