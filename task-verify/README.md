# 协同画板工单验收

这组脚本把工单里的并发、可靠性、历史一致性和性能数字转成可重复执行的契约检查。领域实现位于
[`../examples/collaborative-board/lib`](../examples/collaborative-board/lib)，纯内核检查不依赖第三方包；
真实 Socket.IO 检查使用示例自己的 `socket.io` / `socket.io-client`。

## 一键运行

```sh
bash task-verify/run-checks.sh
```

脚本会依次运行：

```sh
node --expose-gc task-verify/acceptance.mjs
node --expose-gc task-verify/bench.mjs --strict
node --expose-gc task-verify/memory-bench.mjs --strict
node examples/collaborative-board/e2e.mjs
node examples/collaborative-board/e2e-http.mjs
```

如果示例依赖尚未安装，`run-checks.sh` 会执行
`npm --prefix examples/collaborative-board install --no-audit --no-fund`。也可以从仓库根目录运行
`npm run board:check`。

## 现象到契约

| 工单现象 | 实现与断言 |
| --- | --- |
| 聊天侧栏点到 2 席、画板只点到 1 席 | `SeatRegistry` 以 `meetingId + userId` 为规范席位，`tabId/surface/endpointId` 只是端点；两个表面的 `rollCall().seatCount` 都必须等于 1，`surfaceCounts` 同时保留 `chat` 和 `board` 端点。 |
| 主持请人后两块屏幕一转黑一照旧亮 | `BoardHub.removeSeat()` 向该用户的全部端点发送 `board:seat-removed` 和 `board:kick`，并关闭对应 Socket；验收断言两个连接都收到一次踢除、`closed=true`，客户端状态均为 `black`。 |
| 两人收到要求、只有一份应声，后台全量重投导致各拿两回 | `AckLedger` 按 `requestId + userId` 建立稳定 `deliveryId`，应答按权威连接的 `userId` 入账且幂等；`retryPendingAcknowledgement()` 只重投未 ack 用户。测试中断言已应答的 Ada 不收到重试，未应答的 Grace 只收到一次定向重试，客户端同一 delivery 只应用一次。 |
| 同一人两个窗口通知各闪一次、红点翻倍 | `NotificationService` 按用户维护通知序列和未读数；`NotificationWindowState` 配合 `SharedNotificationGate` 按 `userId:notificationId` 全局去重。三个通知到达两个窗口时共有 6 个传输帧（不漏），但只闪 3 次，两个窗口的徽标都取服务端 `unreadCount=3`。 |
| 中途加入看不到旧笔迹 | `StrokeLog` 保存带单调 `seq` 的持久操作；加入时按 `lastSeq` 补发并发送 `board:history-end`。迟到客户端归约后能看到未被擦除的全部笔迹。 |
| 橡皮擦和光标各走各的路 | 笔迹/擦除/清空是带 `seq` 的持久 `board:operation`；光标是 `CursorPresence` 中的临时 `board:cursor`，不进入操作日志和回放计划。 |
| 回放对不齐 | `buildReplayPlan()` 按服务端 `seq` 排序并使用服务端时间生成时间轴；`ReplaySession` 逐帧应用同一归约器。验收断言 seq 顺序、时间单调、定时播放帧数和最终可见笔迹与实时归约一致。 |
| 导出纪要边角被裁 | `buildExportProjection()` 根据可见笔迹和线宽计算内容包围盒，并加默认 32 单位 padding；`renderBoardSvg()` 输出动态 `viewBox`。测试在 `(0,0)`、`(0,1080)`、`(1920,1080)` 等边界放笔，断言 SVG viewBox 覆盖线宽和安全边距，Markdown 纪要包含席位数和笔迹数。 |
| 500 人单板一轮 12.46ms，500 轮后迟滞 | `bench.mjs` 建立 500 个规范用户和 500 个 sink，先预热 50 轮，再连续测量 500 轮；默认跑 3 组，每组 250,000 个扇出帧并逐 sink 核对精确收齐。严格预算为每组中位数 `<= 8ms`、任意单轮最大值 `<= 10.5ms`，且最后 100 轮中位数仍 `<= 8ms`。 |
| 20 万个板名占 45.6MB 且不回落 | `CompactNameIndex` 使用 FNV 哈希、开放寻址槽、共享 UTF-8 字节区和类型数组，避免 20 万个 JS 字符串/对象/Map 条目。`memory-bench.mjs` 创建 200,000 个板名后执行 GC，断言紧凑表 `indexMb <= 30`、GC 堆增长 `<= 30MB`、名称数精确；随后删除全部名称、压缩并 `clear()`，断言存活数回到 0。 |

## 性能与内存口径

基准输出包含每个采样的中位数、p95、p99、均值、最小值、最大值、前/后 100 轮中位数和最慢 5 轮。可用环境变量调整规模：

```sh
BOARD_BENCH_USERS=500 BOARD_BENCH_ROUNDS=500 BOARD_BENCH_SAMPLES=3 \
  node --expose-gc task-verify/bench.mjs --strict

BOARD_NAME_COUNT=200000 BOARD_NAME_LIMIT_MB=30 \
  node --expose-gc task-verify/memory-bench.mjs --strict
```

当前容器中的 Node 24 运行时自身 RSS 基线约 42–48MB，因此内存严格判定以板名紧凑表字节数和 GC 后堆增长为准；脚本仍输出完整 RSS。20 万板名场景的紧凑索引约 `7.5MB`，同机连续三次复跑的进程 RSS 增量约 `27.6–29.1MB`，且删除/清空后索引统计回到接近 0。

性能数字会受同机并行任务影响；严格脚本要求的是预算和正确性，不挑选单次结果。默认 3 个采样全部通过才退出 0。

## 真实 Socket.IO 检查

- `examples/collaborative-board/e2e.mjs` 在进程内启动 Socket.IO v4 和 8 个客户端，覆盖双表面同一 userId 的席位收敛与踢除、两用户应答与定向重试、`board:round` 真实传输、双窗口通知帧、迟到者历史和导出投影。
- `examples/collaborative-board/e2e-http.mjs` 动态导入 `server.mjs`，检查首页、`/app.js`、`/board-lib/*`、`/api/state`、`/api/export`、未知席位的 404 和路径越界保护。

成功时末尾会输出：

```text
COLLABORATIVE BOARD ACCEPTANCE OK
BOARD BENCH OK
BOARD MEMORY BENCH OK
SOCKET.IO E2E OK {...}
HTTP E2E OK {...}
COLLABORATIVE BOARD CHECKS OK
```
