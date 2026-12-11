#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SeatHub, FileHistoryStore } from "../examples/seat-assistant/lib/index.mjs";

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict") || process.env.STRICT === "1";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactsDir = path.join(repoRoot, "artifacts");
fs.mkdirSync(artifactsDir, { recursive: true });

const agents = Number(process.env.SEAT_MEMORY_AGENTS ?? 500);
const messagesPerAgent = Number(process.env.SEAT_MEMORY_MESSAGES ?? 40);
const payloadBytes = Number(process.env.SEAT_MEMORY_PAYLOAD_BYTES ?? 8192);
const limitMb = Number(process.env.SEAT_MEMORY_LIMIT_MB ?? 180);

const root = fs.mkdtempSync(path.join(artifactsDir, "seat-memory-bench-"));
const history = new FileHistoryStore({ root, maxOpenFds: 512 });
const hub = new SeatHub({ history, presenceGraceMs: 60_000 });
const payload = Buffer.alloc(payloadBytes, 0x7a);

const startedAt = performance.now();
for (let agent = 0; agent < agents; agent += 1) {
  const agentId = `memory-agent-${agent}`;
  for (let round = 0; round < messagesPerAgent; round += 1) {
    hub.publish({ agentId, payload });
  }
}
const publishMs = performance.now() - startedAt;

global.gc?.();
await new Promise((resolve) => setTimeout(resolve, 20));
global.gc?.();

const rssMb = process.memoryUsage().rss / (1024 * 1024);
const heapUsedMb = process.memoryUsage().heapUsed / (1024 * 1024);
const stats = history.stats();
const result = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  scenario: "disconnected-seat-history",
  agents,
  messagesPerAgent,
  payloadBytesPerMessage: payloadBytes,
  messages: stats.messages,
  diskPayloadMiB: Number((stats.payloadBytes / 1024 / 1024).toFixed(1)),
  publishMs: Number(publishMs.toFixed(2)),
  rssMb: Number(rssMb.toFixed(1)),
  heapUsedMb: Number(heapUsedMb.toFixed(1)),
  limitMb,
  payloadRetainedBytes: stats.payloadRetainedBytes,
  openFds: stats.openFds,
  pass: rssMb <= limitMb && stats.payloadRetainedBytes === 0 && stats.messages === agents * messagesPerAgent,
};

hub.close();
history.close();
fs.rmSync(root, { recursive: true, force: true });

console.log(JSON.stringify(result, null, 2));
console.log(result.pass ? "MEMORY BENCH OK" : "MEMORY BUDGET EXCEEDED");
if (strict && !result.pass) {
  console.error("MEMORY BENCH STRICT FAILED");
  process.exit(1);
}
