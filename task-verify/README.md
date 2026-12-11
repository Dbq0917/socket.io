# 坐席助手可靠性验收

这组脚本把题面中的对账事故转成可重复执行的契约检查。实现位于
[`../examples/seat-assistant/lib`](../examples/seat-assistant/lib)，不依赖第三方包。

## 一键运行

```sh
bash task-verify/run-checks.sh
```

也可以分开运行：

```sh
node --expose-gc task-verify/acceptance.mjs
node --expose-gc task-verify/bench.mjs --strict
node --expose-gc task-verify/memory-bench.mjs --strict

npm --prefix examples/seat-assistant install
node examples/seat-assistant/e2e.mjs
node examples/seat-assistant/e2e-multi-tab.mjs
```

`run-checks.sh` 会在已安装示例依赖时追加真实 Socket.IO v4 端到端检查；未安装时跳过该可选检查。

## 验收契约

- `110` 个原始帧包含 `70` 条唯一消息和 `40` 个重复帧时，客户端只入账 `70` 条，重复计数为 `40`，未读徽标为 `70` 而不是 `140`。
- 已收到序列 `1..40` 后断线，断线期间产生 `41..70`；同标签页重连并提交 `lastSeq=40` 后，服务端只补发 `30` 条且顺序严格为 `41..70`。
- 重连完成必须收到 `seat:sync:end`，客户端状态为 `synced`；端到端同步延迟断言小于 `800ms`。
- 关闭补偿时，服务端返回 `COMPENSATION_DISABLED`，客户端进入 `error`，不能显示“已同步”。
- 同一坐席的三个标签页中，一个连接短暂断开时，租约宽限期内房间标签页数仍为 `3`；同 `tabId` 重连会取消过期。超过宽限期后才收敛为 `2`。
- `500` 个断线坐席各写 `40` 条 `8KB` 消息后，历史只落盘和保留少量索引/句柄状态，进程 RSS 断言不超过 `180MB`，并能逐条读回 `20,000` 条消息。

## 性能基准

默认负载为 `200` 个坐席、每坐席 `40` 条 `8KB` 消息，每个坐席模拟 `3` 个标签页 sink，即 `8,000` 次持久化发布和 `24,000` 次本地扇出。基准先执行一次不计入的预热，再采样 `7` 轮完整负载。

严格预算：

- 中位数总耗时不超过 `90ms`；
- 所有采样总耗时不超过 `110ms`；
- `200` 次重连补发的最大客户端同步延迟不超过 `800ms`；
- `task-verify/memory-bench.mjs` 在独立进程中运行 `500` 坐席内存场景，RSS 不超过 `180MB`。

可用环境变量调整规模，例如 `SEAT_BENCH_SAMPLES=11 SEAT_BENCH_AGENTS=200 node --expose-gc task-verify/bench.mjs`。计时会受同机并行任务影响，脚本同时输出每次采样、中位数、最佳和最差值；验收以严格脚本的预算判定为准。

## 设计要点

- 消息按 `agentId` 写入只追加的分代理 WAL；每条消息有单调 `seq` 和稳定 `messageId`。服务端不再为每个断线会话复制一份 `8KB` 消息数组。
- 重连时允许额外执行一次历史范围查询，从客户端最后连续序列之后读取；实时帧和补偿帧重叠时由客户端的连续游标与近期序列集合幂等去重。
- 未读数以服务端 `readSeq` 和历史 `latestSeq` 计算，并通过 `seat:sync:end` / `seat:unread` 做权威对账；徽标不按原始帧逐个累加。
- 在线人数由 `PresenceRegistry` 的标签页租约维护，而不是直接使用底层 Socket 房间的瞬时成员集合；短抖动保留宽限，旧连接的关闭不会覆盖同标签页新连接。
- [`../examples/seat-assistant/lib/socketio-binding.mjs`](../examples/seat-assistant/lib/socketio-binding.mjs) 把该层接到 Socket.IO 的 `connection`、`socket.emit`、`socket.on` 和 `socket.join`；示例服务见 [`../examples/seat-assistant/server.mjs`](../examples/seat-assistant/server.mjs)。
