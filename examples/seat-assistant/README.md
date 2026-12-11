# Seat Assistant Reliability Example

这是面向坐席助手多标签页场景的传输无关可靠性层，以及 Socket.IO v4 接入示例。

## 运行演示

```sh
npm install
npm start
```

打开三个标签页：

```text
http://localhost:4173/?agent=seat-1
```

从另一个终端发布消息：

```sh
curl -X POST http://localhost:4173/publish \
  -H 'content-type: application/json' \
  -d '{"agentId":"seat-1","text":"支持消息"}'
```

页面会显示权威未读、同步状态、去重计数、最后序列和房间标签页数。点击“模拟网络抖动重连”可触发同一 `tabId` 的重连与历史补偿。

## 真实 Socket.IO E2E

```sh
npm run e2e
```

该脚本启动真实 `socket.io` 服务和 `socket.io-client`，验证五条实时消息、断线期间三条消息、重连后顺序 `1..8`、零重复和宽限在线状态。

## 接入已有 Socket.IO 服务

```js
import { Server } from "socket.io";
import { SeatHub, FileHistoryStore, attachSeatAssistant } from "./lib/index.mjs";

const io = new Server(httpServer);
const hub = new SeatHub({
  history: new FileHistoryStore({ root: "./seat-history" }),
  presenceGraceMs: 1500,
});

attachSeatAssistant(io, hub);

// 业务消息产生后：
hub.publish({ agentId: "seat-1001", payload: messageBuffer });
```

客户端在连接时携带：

```js
const socket = io({
  auth: { seat: { agentId: "seat-1001", tabId: "persistent-tab-id" } },
});
```

连接后发送 `seat:sync`，携带本标签页最后连续处理的 `lastSeq`；服务端返回 `seat:message` 补偿帧和 `seat:sync:end` 权威未读快照。客户端状态机 `SeatClientState` 负责幂等去重、徽标对账和同步状态。

## 验证

仓库根目录运行：

```sh
bash task-verify/run-checks.sh
```
