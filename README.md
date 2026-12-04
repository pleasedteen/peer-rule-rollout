# 园区设备接入服务 · 规则包分批发布中间件（TypeScript + Node.js）

面向园区设备接入校验规则的**分批发布、断源接力、暂停/回退**本地中间件。
控制端负责提交规则包、指定目标服务与批次顺序、展示各节点收包进度和实际生效版本；
节点把已校验并落盘的分段在同伴间接力，续传只补缺失/损坏段；
全部基于 Node.js 内置 `http` 与本地文件持久化（原子 JSON / JSONL + 分段文件 + 规则包快照），**无运行时第三方依赖**。

## 一条测试命令

```bash
npm install        # 仅安装 typescript / @types/node 两个开发依赖（已装好可跳过）
npm test           # = tsc 构建 + node dist/test/acceptance.js
```

`npm test` 会在本机用真实 loopback HTTP 服务拉起 5+ 个节点与控制端，跑完 6 组场景、120+ 项断言，
正常约 **1~2 秒**给出中文可读结果，结尾打印 `RESULT: PASS —— 全部验收项通过`。
测试进程自身耗时也会打印，并以 80 秒为预算红线。

故障夹具（带时间线和每轮传输表的演练脚本，23 项检查）：

```bash
npm run fixture    # 重建 .data/fixture 并演练：等速接力 / 缺段等待与源恢复 / 暂停回退离线补做
```

**席位交接演练**（题目新增：发布中途旧机下线、已注册备用节点顶替未启用目标）：

```bash
npm run handover   # = tsc 构建 + node dist/scripts/handover-drill.js
# 等价的一条 shell 命令：bash scripts/handover-drill.sh
```

该命令在本机用真实 loopback HTTP 拉起控制端 + 6 个节点（含纯备用 `sp1` 与待下线旧机 `d1`），
约 **1~2 秒**跑完 8 个阶段、60 项可读检查并打印 `RESULT: PASS`，自带 80 秒预算红线。
演练覆盖：断源时旧机独有段 `#0/#2` 在节点出站互斥（单路外传）下逐段接力到替补、
替补哈希验真并原子落盘后控制端回拉字节复核、**交接中途重启控制端与旧机并重试同一原申请后
同一席位只有 `sp1` 一个成员（幂等）**、交接期间席位冻结、交接完成后旧机迟到启用在控制端与
旧机本地双被拒、旧机下线后同一发布继续补齐并逐台启用、后批闸门必须等替补 `sp1` 实际生效才放行。

手动启动真实多进程集群（启动说明见下）：

```bash
npm run start:demo        # 控制端 :8787；c1/c2/c3 :9101-9103（当前批）；l1/l2 :9104-9105（后批）
npm run submit:example   # 提交等长两段演示包，5 个节点从控制端收齐
bash scripts/stop-demo.sh
```

## 验收场景与需求对照

| 题目要求 | 实现 | 测试位置 |
| --- | --- | --- |
| 运维提交规则包、指定目标服务与批次顺序 | `POST /api/releases`（`pack` + `batches[{id,order,nodeIds}]`） | 场景 1 |
| 查看各节点收包进度与实际生效版本 | `GET /api/releases/:id` 详情含每节点 `phase/have/total/ready/effectiveVersion` 与最近接力视图 | 场景 1/2 |
| 同一输入调用各节点校验入口，对比切版前后 | 节点 `POST /agent/validate`，规则引擎 `src/domain/rules.ts`；夹具输入 `SAME_INPUT_BEFORE_AFTER` 旧版 allow、新版因 `firmware<2.0.0` deny | 场景 1 逐台验证 |
| 断源后未收齐节点把**已校验并落盘**分段传给同伴 | 节点间直推 `PUT /agent/segments/:rid/:i`（sha256+长度校验、原子落盘）；调度器只规划、数据面 P2P | 场景 1 两轮 |
| 续传只补缺失或损坏分段 | 规划器按 `have/corrupt` 生成需求；接收端幂等；启动巡检隔离损坏段；源端拉取跳过完好段 | 场景 2/3 |
| 缺段无副本时继续旧规则、显示等待补齐 | `unfulfillable[reason=no-holder]` 写入轮次报告与控制端 `relayStatus`；节点 `phase=collecting`、校验仍走基线快照 | 场景 2 |
| 来源恢复后接着跑同一次发布 | 同一 `releaseId`、同一数据目录；源闸门恢复后只拉缺失段 | 场景 2 |
| 每服务同时最多向一个对端传包，留资源给校验 | 节点级出站互斥锁（同一时刻一个外传任务）+ 规划器每发送者每轮至多一段；校验入口独立无锁 | 场景 1 并发外传断言 |
| 当前批逐台启用；后批提前收包；前批全部实际生效后才切换 | `POST /api/releases/:id/enable {nodeId}` 逐台；控制端按 `batch.order` 实时校验前批所有节点 `phase=enabled & effectiveVersion=目标版本`，否则 409 `batch-gate` | 场景 1 |
| 等速场景：两轮后当前批三节点全部 ready 并完成切换 | 确定性轮次规划器 `src/relay/planner.ts`（DFS 最优 + 大规模贪心兜底），实际调度见下表 | 场景 1 |
| 暂停以节点确认收到决定为界；确认后可继续收包，恢复后才能切 | 决策带单调 seq，控制端推送并以节点回执写 `delivery.confirmed`；节点 `paused` 持久化，启用返回 409 `paused`；收包/接力不受影响 | 场景 4 |
| 回退确认后恢复并保持发布前规则；失联也能本地切回，无需重写整包 | 节点启动即写基线不可变快照 `packs/<version>.pack.json`；回退只切换 active 指针；`POST /agent/releases/:id/local-rollback` 不依赖控制端 | 场景 5 |
| 离线节点重连补做回退 | 决策日志持久化；节点心跳拉取 `decisions/pending?since=<seq>` 按序应用并 ack | 场景 5（真实停进程+重启） |
| SQLite 或本地文件持久化；控制端/服务重启接续 | 原子 JSON 状态 + JSONL 事件 + 分段文件；验收场景 3 重启控制端与节点、场景 5 离线重连；另用真实进程手工验证过 | 场景 3/5 |
| **发布中途用已注册备用节点替换尚未启用的目标，沿用原发布/批次/清单** | `POST /api/releases/:id/seat-replace {oldNodeId,standbyNodeId,requestKey?}`：按原槽位把 `batch.nodeIds` 中的旧机原位换成替补，`releaseId/batch.id/batch.order/manifest` 全部不变；替补必须已在 `registry.json` 注册且未作为本发布目标；旧机已 `enabled` 则 409 `target-already-enabled` | 场景 6、`npm run handover` 阶段 1 |
| **断源时旧机独有完好段在单路外传限制下接力到替补；替补验真落盘后才能确认旧机可下线** | 交接单 `SeatHandover` 记录 `uniqueIndexes`（申请时按集群实况计算“旧机持有且无其他完好副本”的段）；数据面仍走节点直推 `/agent/relay/send`（节点级出站互斥 + 规划器每发送者每轮至多一段）；接收端 sha256+长度校验、原子落盘；`POST /api/releases/:id/seat-retire` 前控制端用 `GET /agent/segments/:rid/:i` 回拉替补磁盘字节独立复核，缺一段即 409 `handover-not-verified` | 场景 6、演练阶段 3/5/6 |
| **交接期间该席位不能切版，其他节点照常推进** | 交接单 `status!=completed` 时对替补的启用返回 409 `seat-handover`；其他批次成员与其他批次的收包/接力/启用不受影响（`RelayRunner.runHandoverRound` 把旧机作为在途发送者纳入规划） | 场景 6、演练阶段 2/5 |
| **交接完成后迟到的启用指令也不能让旧机切版** | 控制端 `enableNode` 先查交接单：旧机一律 409 `seat-replaced`（无论是否还在批次名册、旧机是否在线）；替换时向旧机下发带单调 seq 的 `seat-replace` 决策并持久化 `state.seatReplaced`，旧机本地 `/agent/releases/:id/enable` 直接 409 `seat-replaced`（控制端失联/指令迟到/直连均拦截）；重启后标记仍在 | 场景 6、演练阶段 2/4/6/7 |
| **后批要等替补实际生效才放行** | 替换是原位修改 `batch.nodeIds`，既有批次闸门逐节点实时核验前批 `phase=enabled & effectiveVersion=目标版本`，因此闸门自然把替补计入；替补未启用时后批启用返回 409 `batch-gate` 且 `extra.previousNode=替补 id` | 场景 6、演练阶段 7 |
| **重启并重试原申请后同一席位只留下一个成员** | 交接单以 `requestKey`（缺省由 `rid|old|standby` 确定性派生）幂等去重；重试返回同一 `handoverId/replayed=true`，不新建交接单、不重复加成员；交接单随发布聚合原子落盘，控制端重启后恢复；旧机同目录重启后 `seatReplaced` 与分段库存保留 | 场景 6、演练阶段 4 |
| **旧机下线后同一发布继续补齐、逐台启用** | 停旧机进程后 `RelayRunner.runUntilReady` 用现存副本继续收敛（同 `releaseId`），c1/替补/c2 逐台启用并同输入复验，后批补齐后逐台启用 | 场景 6、演练阶段 7 |
| 本地故障夹具 + 启动说明 + 一条测试命令 | `scripts/fault-fixture.ts`、`scripts/handover-drill.ts`、`scripts/start-demo.sh`、本 README、`npm test` / `npm run fixture` / `npm run handover` | — |

### 等速两轮接力的确定性调度（测试实际输出）

初始（源端关停时）：`l1={段0}`、`l2={段1}`（两段等大，合为整包）；`c1/c2/c3=∅`。

| 轮次 | 传输（每发送者最多一段；接收方可多收） | 轮后库存 |
| --- | --- | --- |
| 第 1 轮 | `l1→c1#0`、`l2→c2#1`（分散播种，避免一个节点拿全段） | `c1={0}`、`c2={1}` |
| 第 2 轮 | `c1→c2#0`、`c2→c1#1`、`l1→c3#0`、`l2→c3#1` | **`c1/c2/c3` 均为 `{0,1}`，全部 ready** |
| 第 3 轮（后批） | `c1→l1#1`、`c2→l2#0` | `l1/l2` 收齐 |

轮次模型：传一段计一轮；一轮内不同发送者并发、同一发送者仅一段；一个接收者可在同一轮从多个对端收段（`c3` 在第 2 轮同时收两段）。
夹具给每段加 12~25ms 固定等速延迟（`transferDelayMs`），逻辑轮数与墙钟时间都会打印。

## 席位交接：发布中途用备用节点替换待下线目标

适用于“发布进行到一半，某台尚未启用的设备必须下线”的运维场景。核心约束是
**发布身份不变、席位成员可换、数据先于下线安全落地、切版权限随交接单调收**。

### 状态机与接口

```
POST /api/releases/:rid/seat-replace
  { oldNodeId, standbyNodeId, reason?, requestKey? }
  → { ok, handover: SeatHandover, replayed }
```

- 校验：发布存在；`oldNodeId` 在某批次席位上且其状态不是 `enabled/目标版本`（只能替换未启用目标）；
  `standbyNodeId` 已在控制端注册表且不是本发布既有目标，否则分别返回 `404 standby-not-registered` /
  `409 target-already-enabled` / `409 standby-already-target`。
- 动作：计算旧机**独有完好段** `uniqueIndexes`；把该批次 `nodeIds[seatIndex]` 原位替换为替补
  （批次 `id/order`、`releaseId`、`manifest` 全部不变）；向替补幂等下发同一清单；
  向旧机追加一条单调 seq 的 `seat-replace` 决策并推送（节点回执写 delivery，离线则重连补做）。
- 幂等：`requestKey` 缺省时由 `sha256(rid|old|standby)` 派生；重复/重试返回同一交接单与
  `replayed:true`，控制端重启后凭 `releases/<rid>.json` 中的 `handovers` 恢复。

```
接力数据面（复用既有机制，无新通道）
  每段：POST <oldBaseUrl>/agent/relay/send { toBaseUrl:<standbyBaseUrl>, releaseId, index }
  → 旧机出站互斥保证同一时刻一路外传；接收端 sha256+长度校验 → 临时文件+rename 原子落盘
  调度：RelayRunner.runHandoverRound(rid, handover, round) 把旧机作为在途 holder 纳入规划，
        仍遵守“每发送者每轮至多一段、接收方可多收”。

POST /api/releases/:rid/seat-retire { handoverId? }
  → 控制端先 GET 替补 /agent/segments/:rid/:i 回拉 uniqueIndexes 字节独立复核哈希；
    全部通过才把交接单置为 completed、oldDecommissioned=true，否则 409 handover-not-verified。
```

### 切版拦截矩阵

| 调用方 / 时机 | 结果 |
| --- | --- |
| 控制端 `enable {nodeId: standby}`，交接未 completed | `409 seat-handover`（席位冻结） |
| 控制端 `enable {nodeId: old}`，任何时机（交接中/完成后/旧机已停） | `409 seat-replaced`（交接单永久记录） |
| 直连旧机 `POST /agent/releases/:rid/enable`，收到 `seat-replace` 决策后（含重启后） | 节点本地 `409 seat-replaced`（`state.json` 持久化标记，控制端失联也拦） |
| 后批 `enable`，前批席位的替补尚未 `phase=enabled & effectiveVersion=目标` | `409 batch-gate`，`extra.previousNode=<standby>` |
| 其他批次成员 / 其他批次节点在交接期间 | 收包、接力、启用完全不受影响 |
| 替补在交接 completed 且整包 ready 后 `enable` | 正常逐台切换；同一输入由 allow 变 deny |

### 演练脚本时间线（`npm run handover`，约 1 秒、60 项检查）

四段等长包场景：`b-current=[c1,d1,c2]`（`d1` 为待下线旧机）、`b-later=[l1,l2]`、`sp1` 为已注册纯备用。
源在线时播种 `d1={0,2}`（独有）、`c1={1}`、`c2={3}`，随后断源。脚本依次验证：
替换受理与名册原位变更 → 三类切版拦截与未验真禁下线 → H1 传 `#0` →
**重启控制端（同目录/端口）与旧机 d1（同数据目录）后用同一请求体重试**（同交接单、同 key、
名册 `[c1,sp1,c2]` 仅一个 sp1）→ H2 传 `#2`、磁盘哈希证据、并发外传被互斥串行化 →
交接感知轮中其他节点照常推进 → `seat-retire` 完成并复测迟到启用 → 停 d1 →
`runUntilReady` 补齐 `c1/sp1/c2` → 逐台启用 c1/c2 后证明 l1 被 batch-gate 点名 sp1 →
启用 sp1 并同输入复验 → 补齐并启用 l1/l2 → 终态 5 成员全部 enabled、持久化产物齐备。

## 目录结构

```
src/
  domain/rules.ts          # 规则模型、校验引擎、基线规则、等长两段/四段夹具包构造
  shared/
    types.ts               # 全部领域类型
    protocol.ts            # HTTP DTO
    util.ts                # sha256、切分、端口、时间
    persistence.ts         # 原子写 / JSONL / 目录遍历
    http.ts                # 零依赖 HTTP 客户端与服务端工具
  node/
    NodeStore.ts           # 节点文件存储：state.json、segments/、packs/、quarantine/
    NodeAgent.ts           # 节点 Agent：收包/组装/接力/决策状态机/启用/回退/校验 HTTP 入口
    main.ts                # 节点进程入口（--id/--port/--data-dir/--control-url）
  control/
    ControlStore.ts        # 控制端持久化：releases/、decisions/、registry.json、事件日志
    ControlServer.ts      # 控制端 HTTP API、批次闸门、决策投递/回执、发布源分段
    main.ts                # 控制端进程入口（--port/--data-dir）
  source/SourceServer.ts   # 维护窗口规则源（可在线/断源/恢复，记录分段请求）
  relay/
    planner.ts             # 单轮最优接力规划（发送者容量约束 + 缺/损需求 + 批次优先级）
    RelayRunner.ts         # 轮次执行：拉实况 → 规划 → 并发 P2P 传输 → 报告（含 runHandoverRound 交接轮）
  harness/ClusterHarness.ts# 本地故障夹具装配器（真实 HTTP、临时目录、停/重启、损坏注入）
scripts/
  fault-fixture.ts         # 故障夹具演练（npm run fixture）
  handover-drill.ts         # 席位交接一条命令演练（npm run handover，60 项检查 / 80s 红线）
  handover-drill.sh         # 上述演练的 shell 入口（bash scripts/handover-drill.sh）
  submit-example.ts        # 向手动集群提交演示包并分发
  start-demo.sh / stop-demo.sh
test/acceptance.ts         # 验收测试（npm test，场景 1~6 共 122 项断言）
examples/validate-same-input.json
```

## 手动启动与接口体验

```bash
# 终端 1：启动控制端 + 5 节点（数据在 .data/demo，日志在 .data/demo/logs）
npm run start:demo

# 终端 2：提交演示包并让节点从控制端收齐
npm run submit:example
```

然后用 curl 体验切版前后（`examples/validate-same-input.json` 中输入
`firmware=1.9.0`：基线 v1 放行，新版 v2 要求 `firmware>=2.0.0` 会拒绝）：

```bash
RID=$(curl -s http://127.0.0.1:8787/api/releases | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).releases[0].releaseId))")

# 切版前：c1 旧规则 allow
curl -s -X POST http://127.0.0.1:9101/agent/validate \
  -H 'content-type: application/json' -d @examples/validate-same-input.json

# 逐台启用当前批
curl -s -X POST http://127.0.0.1:8787/api/releases/$RID/enable \
  -H 'content-type: application/json' -d '{"nodeId":"c1"}'

# 切版后：同一输入 deny（min-firmware-2）
curl -s -X POST http://127.0.0.1:9101/agent/validate \
  -H 'content-type: application/json' -d @examples/validate-same-input.json

# 查看各节点进度 / 决策 / 注册节点
curl -s http://127.0.0.1:8787/api/releases/$RID | jq .detail.nodeStates
curl -s http://127.0.0.1:8787/api/nodes

# 暂停 / 恢复 / 回退（以节点确认回执为准）
curl -s -X POST http://127.0.0.1:8787/api/releases/$RID/decisions \
  -H 'content-type: application/json' -d '{"type":"pause","targetNodeId":"c2","reason":"人工暂停"}'
curl -s -X POST http://127.0.0.1:8787/api/releases/$RID/decisions \
  -H 'content-type: application/json' -d '{"type":"resume","targetNodeId":"c2"}'
curl -s -X POST http://127.0.0.1:8787/api/releases/$RID/decisions \
  -H 'content-type: application/json' -d '{"type":"rollback","targetNodeId":"c2"}'

bash scripts/stop-demo.sh
```

也可以单独启动任意进程：

```bash
node dist/src/control/main.js --port 8787 --data-dir .data/control
node dist/src/node/main.js --id c1 --port 9101 --data-dir .data/nodes/c1 --control-url http://127.0.0.1:8787
```

重启同一命令（或 `start-demo.sh` 再次启动）会复用数据目录，自动巡检分段哈希、恢复发布状态、
重新注册并补拉漏收决策。

## 持久化布局

```
<dataDir>/control/
  registry.json                 # 节点 id → baseUrl（含已注册备用节点）
  releases/<releaseId>.json     # 发布聚合：清单、批次（席位成员）、各节点最近上报、接力视图、handovers 交接单
  decisions/<releaseId>.json    # 决策序列（seq、类型含 seat-replace、目标、每节点投递确认状态）
  packages/<releaseId>.pack.bin # 提交时留存的整包（控制端可作发布源）
  control-events.jsonl          # 审计事件（含 seat-replace-requested / seat-retire-confirmed）
<dataDir>/nodes/<nodeId>/
  node.json  state.json         # 配置 + 全部发布状态（have/corrupt/phase/版本水位/决策 seq/seatReplaced）
  packs/<version>.pack.json     # 不可变规则包快照（基线 + 目标版；回退的本地锚点）
  segments/<releaseId>/seg-<i>.bin + seg-<i>.meta.json
  quarantine/<releaseId>/...    # 哈希不符被隔离的损坏分段
  events.jsonl
```

所有状态写入采用“临时文件 + rename”原子替换；决策与事件追加 JSONL。
测试集群默认使用系统临时目录 `mkdtemp`（输出中会打印路径），夹具使用 `.data/fixture/`，演示使用 `.data/demo/`。

## 故障注入方式（夹具已内置，也可手动复现）

- **断源**：`SourceServer.setOnline(false)`（分段接口 503）或直接关闭源进程；恢复 `setOnline(true)`。
- **分段损坏**：改写 `nodes/<id>/segments/<rid>/seg-<i>.bin` 首字节后重启节点，启动巡检隔离并标记 `corrupt`，下一轮只补该段。
- **节点离线**：停止节点进程；期间下发的决策在控制端为 `pending`；重启后节点心跳自动拉取并按序应用（离线补做回退）。
- **控制端失联本地回退**：关闭控制端后直接 `POST http://<node>/agent/releases/<rid>/local-rollback`，节点凭本地基线快照切回。
- **并发外传**：同时向同一节点的 `/agent/relay/send` 发两个请求，出站互斥保证串行（验收场景 1 末有断言）。
- **席位交接**：`POST /api/releases/:rid/seat-replace` 用已注册备用节点替换未启用目标，随后按 `scripts/handover-drill.ts` 的时间线断源接力、重启控制端/旧机并重试原申请、`seat-retire` 确认下线；`npm run handover` 一键复演（60 项检查）。

## 设计说明

- **调度与数据面分离**：控制端/`RelayRunner` 只根据各节点自报的已校验库存计算轮次计划；
  分段字节始终由发送节点直推接收节点，不经过控制端转发，控制端不是带宽瓶颈。
- **规划器最优性**：单轮选择在“发送者至多一段、需求至多一次、接收方可多收”约束下，
  按“覆盖接收数 → 投递段数 → 轮后齐包数 → 清单字典序”求最优（小集群 DFS 精确搜索，规模超阈值退化为确定性贪心）。
- **版本行为可观测**：每个校验结果都带 `version` 与命中的 `ruleId`，切版前后用完全相同的输入即可对比。
- **资源隔离**：接力传输是异步 HTTP I/O，节点校验入口不持有传包锁；出站互斥仅约束外传任务本身。

## 环境

- Node.js ≥ 20（开发验证版本 v22.23.4，使用内置 `node:http`/`node:crypto`/`node:fs`）
- 依赖安装仅需 `typescript` 与 `@types/node`（devDependencies），测试不依赖网络或外部服务。
