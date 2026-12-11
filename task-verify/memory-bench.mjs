#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { CompactNameIndex } from "../examples/collaborative-board/lib/index.mjs";

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict") || process.env.BOARD_MEMORY_STRICT === "1";
const NAME_COUNT = Number(process.env.BOARD_NAME_COUNT ?? 200_000);
const LIMIT_MB = Number(process.env.BOARD_NAME_LIMIT_MB ?? 30);
const MB = 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const memorySnapshot = () => {
  const usage = process.memoryUsage();
  return {
    rssMb: Number((usage.rss / MB).toFixed(2)),
    heapUsedMb: Number((usage.heapUsed / MB).toFixed(2)),
    heapTotalMb: Number((usage.heapTotal / MB).toFixed(2)),
    externalMb: Number((usage.external / MB).toFixed(2)),
  };
};

global.gc?.();
await sleep(30);
global.gc?.();
const before = memorySnapshot();

const index = new CompactNameIndex();
const addStartedAt = performance.now();
for (let nameIndex = 0; nameIndex < NAME_COUNT; nameIndex += 1) {
  index.add(`board-name-${nameIndex}`);
}
const addMs = Number((performance.now() - addStartedAt).toFixed(2));

global.gc?.();
await sleep(30);
global.gc?.();
const afterCreate = memorySnapshot();
const stats = index.stats();
const heapGrowthMb = Number(Math.max(0, afterCreate.heapUsedMb - before.heapUsedMb).toFixed(2));
const createPass =
  stats.liveNames === NAME_COUNT &&
  stats.indexMb <= LIMIT_MB &&
  heapGrowthMb <= LIMIT_MB;

const deleteStartedAt = performance.now();
for (let nameIndex = 0; nameIndex < NAME_COUNT; nameIndex += 1) {
  index.delete(`board-name-${nameIndex}`);
}
const deleteMs = Number((performance.now() - deleteStartedAt).toFixed(2));
index.compact();
global.gc?.();
await sleep(30);
global.gc?.();
const afterDelete = memorySnapshot();
const afterDeleteStats = index.stats();

index.clear();
global.gc?.();
await sleep(30);
global.gc?.();
const afterClear = memorySnapshot();
const afterClearStats = index.stats();

const result = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  scenario: "200,000 resident board names with compact open-addressing table",
  nameCount: NAME_COUNT,
  limitMb: LIMIT_MB,
  before,
  create: {
    addMs,
    ...afterCreate,
    heapGrowthMb,
    compactIndexBytes: stats.indexBytes,
    compactIndexMb: stats.indexMb,
    tableCapacity: stats.capacity,
    nameBytes: stats.bytesUsed,
    liveNames: stats.liveNames,
    pass: createPass,
  },
  release: {
    deleteMs,
    afterDelete,
    liveNames: afterDeleteStats.liveNames,
    compactIndexMb: afterDeleteStats.indexMb,
    afterClear,
    afterClearLiveNames: afterClearStats.liveNames,
    afterClearIndexMb: afterClearStats.indexMb,
  },
  pass: createPass && afterDeleteStats.liveNames === 0 && afterClearStats.liveNames === 0,
};

console.log(JSON.stringify(result, null, 2));
console.log(result.pass ? "BOARD MEMORY BENCH OK" : "BOARD MEMORY BENCH FAILED");
if (strict && !result.pass) {
  console.error("BOARD MEMORY STRICT FAILED");
  process.exit(1);
}
