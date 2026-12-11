#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  SeatHub,
  SeatClientState,
  FileHistoryStore,
  SEAT_EVENTS,
} from "../examples/seat-assistant/lib/index.mjs";

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict") || process.env.STRICT === "1";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactsDir = path.join(repoRoot, "artifacts");
fs.mkdirSync(artifactsDir, { recursive: true });

const AGENTS = Number(process.env.SEAT_BENCH_AGENTS ?? 200);
const ROUNDS = Number(process.env.SEAT_BENCH_ROUNDS ?? 40);
const PAYLOAD_BYTES = Number(process.env.SEAT_BENCH_PAYLOAD_BYTES ?? 8192);
const TABS_PER_AGENT = Number(process.env.SEAT_BENCH_TABS ?? 3);
const SAMPLES = Number(process.env.SEAT_BENCH_SAMPLES ?? 7);
const TARGET_TOTAL_MS = 90;
const HARD_TOTAL_MS = 110;
const RECONNECT_LIMIT_MS = 800;

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(artifactsDir, prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function median(values) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[index];
}

class BenchSink {
  constructor(id) {
    this.id = id;
    this.events = 0;
    this.messages = 0;
    this.payloadBytes = 0;
  }

  send(event, payload) {
    this.events += 1;
    if (event === SEAT_EVENTS.MESSAGE) {
      this.messages += 1;
      this.payloadBytes += payload.payload?.length ?? 0;
    }
  }

  on() {}
  onClose() {}
}

class ReplayConnection {
  constructor(id, client) {
    this.id = id;
    this.client = client;
    this.sent = 0;
  }

  send(event, payload) {
    this.sent += 1;
    this.client.handleEvent(event, payload);
  }

  on() {}
  onClose() {}
}

function runIngestSample(sampleIndex, keepForReplay = false) {
  const root = createTempDir(`seat-bench-ingest-${sampleIndex}-`);
  const history = new FileHistoryStore({ root, maxOpenFds: 512 });
  const hub = new SeatHub({ history, presenceGraceMs: 60_000 });
  const payload = Buffer.alloc(PAYLOAD_BYTES, 0x53);
  const sinksByAgent = [];

  for (let agent = 0; agent < AGENTS; agent += 1) {
    const agentId = `agent-${agent}`;
    const sinks = [];
    for (let tab = 0; tab < TABS_PER_AGENT; tab += 1) {
      const tabId = `tab-${tab}`;
      const sink = new BenchSink(`sink-${agent}-${tab}`);
      const state = hub.attachConnection(sink, { agentId, tabId });
      hub.handleSync(state, { agentId, tabId, lastSeq: 0 });
      sinks.push(sink);
    }
    sinksByAgent.push(sinks);
  }

  const waveTimes = [];
  const startedAt = performance.now();
  for (let round = 1; round <= ROUNDS; round += 1) {
    const waveStartedAt = performance.now();
    for (let agent = 0; agent < AGENTS; agent += 1) {
      hub.publish({ agentId: `agent-${agent}`, payload });
    }
    waveTimes.push(performance.now() - waveStartedAt);
  }
  const totalMs = performance.now() - startedAt;

  for (const sinks of sinksByAgent) {
    for (const sink of sinks) {
      if (sink.messages !== ROUNDS) {
        throw new Error(`sink ${sink.id} received ${sink.messages}, expected ${ROUNDS}`);
      }
    }
  }

  let reconnect = null;
  if (keepForReplay) {
    const latencies = [];
    for (let agent = 0; agent < AGENTS; agent += 1) {
      const agentId = `agent-${agent}`;
      const client = new SeatClientState({ agentId, tabId: "reconnect-tab" });
      const connection = new ReplayConnection(`replay-${agent}`, client);
      const state = hub.attachConnection(connection, { agentId, tabId: "reconnect-tab" });
      client.beginSync();
      hub.handleSync(state, { agentId, tabId: "reconnect-tab", lastSeq: 0 });
      if (client.accepted !== ROUNDS || client.syncState !== "synced") {
        throw new Error(`reconnect for ${agentId} accepted ${client.accepted}, state ${client.syncState}`);
      }
      latencies.push(client.syncLatencyMs ?? Infinity);
    }
    reconnect = {
      agents: AGENTS,
      medianLatencyMs: Number(median(latencies).toFixed(3)),
      p95LatencyMs: Number(percentile(latencies, 0.95).toFixed(3)),
      maxLatencyMs: Number(Math.max(...latencies).toFixed(3)),
      limitMs: RECONNECT_LIMIT_MS,
      pass: Math.max(...latencies) <= RECONNECT_LIMIT_MS,
    };
  }

  if (!keepForReplay) {
    hub.close();
    history.close();
    removeDir(root);
  }

  return {
    sampleIndex,
    totalMs,
    waveMedianMs: median(waveTimes),
    waveMaxMs: Math.max(...waveTimes),
    reconnect,
    root,
    hub,
    history,
  };
}

console.log("warmup: one full 200 x 40 workload is excluded from measurements");
runIngestSample(999, false);

const samples = [];
let finalSample = null;
for (let index = 0; index < SAMPLES; index += 1) {
  const keep = index === SAMPLES - 1;
  const sample = runIngestSample(index, keep);
  samples.push(sample);
  if (keep) {
    finalSample = sample;
  } else {
    console.log(
      `sample ${index + 1}/${SAMPLES}: ${sample.totalMs.toFixed(2)}ms total, wave median ${sample.waveMedianMs.toFixed(2)}ms`,
    );
  }
}

const totals = samples.map((sample) => sample.totalMs);
const ingest = {
  agents: AGENTS,
  roundsPerAgent: ROUNDS,
  payloadBytes: PAYLOAD_BYTES,
  tabsPerAgent: TABS_PER_AGENT,
  operations: AGENTS * ROUNDS,
  fanoutFrames: AGENTS * ROUNDS * TABS_PER_AGENT,
  payloadMiB: Number(((AGENTS * ROUNDS * PAYLOAD_BYTES) / 1024 / 1024).toFixed(1)),
  samples: SAMPLES,
  totalMsBySample: totals.map((value) => Number(value.toFixed(2))),
  medianTotalMs: Number(median(totals).toFixed(2)),
  bestTotalMs: Number(Math.min(...totals).toFixed(2)),
  worstTotalMs: Number(Math.max(...totals).toFixed(2)),
  medianWaveMs: Number(median(samples.map((sample) => sample.waveMedianMs)).toFixed(2)),
  targetMs: TARGET_TOTAL_MS,
  hardLimitMs: HARD_TOTAL_MS,
  targetPass: median(totals) <= TARGET_TOTAL_MS,
  hardPass: Math.max(...totals) <= HARD_TOTAL_MS,
};

const reconnect = finalSample.reconnect;

finalSample.hub.close();
finalSample.history.close();
removeDir(finalSample.root);

const pass = ingest.targetPass && ingest.hardPass && reconnect.pass;
const summary = {
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    exposeGc: typeof global.gc === "function",
  },
  ingest,
  reconnect,
  pass,
};

console.log(JSON.stringify(summary, null, 2));
console.log(pass ? "BENCH OK" : "BENCH BUDGET EXCEEDED");

if (strict && !pass) {
  console.error("BENCH STRICT FAILED");
  process.exit(1);
}
