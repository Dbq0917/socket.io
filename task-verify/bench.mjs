#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { BoardHub, BOARD_EVENTS } from "../examples/collaborative-board/lib/index.mjs";

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict") || process.env.BOARD_BENCH_STRICT === "1";

const USER_COUNT = Number(process.env.BOARD_BENCH_USERS ?? 500);
const ROUND_COUNT = Number(process.env.BOARD_BENCH_ROUNDS ?? 500);
const WARMUP_ROUNDS = Number(process.env.BOARD_BENCH_WARMUP ?? 50);
const SAMPLE_COUNT = Number(process.env.BOARD_BENCH_SAMPLES ?? 3);
const TARGET_MEDIAN_MS = 8;
const HARD_MAX_MS = 10.5;

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[index] ?? 0;
}

function roundNumber(value, digits = 3) {
  return Number(value.toFixed(digits));
}

class BenchSink {
  constructor(id) {
    this.id = id;
    this.rounds = 0;
    this.frames = 0;
    this.lastRoundSeq = 0;
  }

  send(event, payload) {
    this.frames += 1;
    if (event === BOARD_EVENTS.ROUND) {
      this.rounds += 1;
      this.lastRoundSeq = payload.roundSeq;
    }
  }

  on() {}
  onClose() {}
  close() {}
}

function runSample(sampleIndex) {
  global.gc?.();
  const hub = new BoardHub();
  const boardId = "bench-board";
  const meetingId = "bench-meeting";
  hub.createBoard({ boardId, meetingId, name: "五百人单板" });
  const sinks = [];

  for (let userIndex = 0; userIndex < USER_COUNT; userIndex += 1) {
    const sink = new BenchSink(`bench-sink-${userIndex}`);
    hub.attachConnection(sink, {
      meetingId,
      userId: `bench-user-${userIndex}`,
      displayName: `用户 ${userIndex + 1}`,
      surface: "board",
      tabId: `bench-tab-${userIndex}`,
    });
    hub.joinBoard(sink.id, { boardId });
    sinks.push(sink);
  }

  for (let warmupIndex = 0; warmupIndex < WARMUP_ROUNDS; warmupIndex += 1) {
    hub.dispatchRound(boardId);
  }
  for (const sink of sinks) {
    sink.rounds = 0;
  }

  const latencies = [];
  const wallStartedAt = performance.now();
  for (let roundIndex = 0; roundIndex < ROUND_COUNT; roundIndex += 1) {
    const result = hub.dispatchRound(boardId);
    latencies.push(result.elapsedMs);
  }
  const wallMs = performance.now() - wallStartedAt;

  for (const sink of sinks) {
    if (sink.rounds !== ROUND_COUNT) {
      throw new Error(`sink ${sink.id} received ${sink.rounds} rounds, expected ${ROUND_COUNT}`);
    }
    if (sink.lastRoundSeq !== WARMUP_ROUNDS + ROUND_COUNT) {
      throw new Error(`sink ${sink.id} last round ${sink.lastRoundSeq}`);
    }
  }

  const firstWindow = latencies.slice(0, Math.min(100, latencies.length));
  const lastWindow = latencies.slice(-Math.min(100, latencies.length));
  const worstRounds = latencies
    .map((latencyMs, index) => ({ round: index + 1, latencyMs: roundNumber(latencyMs) }))
    .sort((left, right) => right.latencyMs - left.latencyMs)
    .slice(0, 5);

  const sample = {
    sampleIndex,
    users: USER_COUNT,
    rounds: ROUND_COUNT,
    warmupRounds: WARMUP_ROUNDS,
    fanoutFrames: USER_COUNT * ROUND_COUNT,
    wallMs: roundNumber(wallMs, 2),
    medianMs: roundNumber(median(latencies)),
    p95Ms: roundNumber(percentile(latencies, 0.95)),
    p99Ms: roundNumber(percentile(latencies, 0.99)),
    meanMs: roundNumber(latencies.reduce((sum, value) => sum + value, 0) / latencies.length),
    minMs: roundNumber(Math.min(...latencies)),
    maxMs: roundNumber(Math.max(...latencies)),
    first100MedianMs: roundNumber(median(firstWindow)),
    last100MedianMs: roundNumber(median(lastWindow)),
    worstRounds,
    correctness: {
      allSinksReceivedExactly: true,
      missingRounds: 0,
      duplicateRounds: 0,
    },
  };
  hub.close();
  return sample;
}

const samples = [];
for (let sampleIndex = 0; sampleIndex < SAMPLE_COUNT; sampleIndex += 1) {
  const sample = runSample(sampleIndex);
  samples.push(sample);
  console.log(
    `sample ${sampleIndex + 1}/${SAMPLE_COUNT}: median ${sample.medianMs}ms, p95 ${sample.p95Ms}ms, max ${sample.maxMs}ms, wall ${sample.wallMs}ms`,
  );
}

const worstMedianMs = roundNumber(Math.max(...samples.map((sample) => sample.medianMs)));
const worstMaxMs = roundNumber(Math.max(...samples.map((sample) => sample.maxMs)));
const stableDrift = samples.every(
  (sample) => sample.last100MedianMs <= TARGET_MEDIAN_MS,
);
const pass =
  samples.every((sample) => sample.medianMs <= TARGET_MEDIAN_MS) &&
  samples.every((sample) => sample.maxMs <= HARD_MAX_MS) &&
  stableDrift &&
  samples.every((sample) => sample.correctness.allSinksReceivedExactly);

const summary = {
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    exposeGc: typeof global.gc === "function",
  },
  scenario: "500-person collaborative board consecutive fanout rounds",
  budget: {
    targetMedianMs: TARGET_MEDIAN_MS,
    hardMaxMs: HARD_MAX_MS,
    targetDescription: "median single-round coordinator/fanout cost must enter 8ms",
    hardDescription: "no measured round may exceed 10.5ms",
  },
  config: { USER_COUNT, ROUND_COUNT, WARMUP_ROUNDS, SAMPLE_COUNT },
  samples,
  aggregate: {
    worstMedianMs,
    worstMaxMs,
    lastWindowStableUnderTarget: stableDrift,
  },
  pass,
};

console.log(JSON.stringify(summary, null, 2));
console.log(pass ? "BOARD BENCH OK" : "BOARD BENCH BUDGET EXCEEDED");
if (strict && !pass) {
  console.error("BOARD BENCH STRICT FAILED");
  process.exit(1);
}
