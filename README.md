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

`npm test` 会在本机用真实 loopback HTTP 服务拉起 5+ 个节点与控制端，跑完 5 组场景、80+ 项断言，
正常约 **2~4 秒**给出中文可读结果，结尾打印 `RESULT: PASS —— 全部验收项通过`。
测试进程自身耗时也会打印，并以 80 秒为预算红线。

故障夹具（带时间线和每轮传输表的演练脚本，23 项检查）：

```bash
npm run fixture    # 重建 .data/fixture 并演练：等速接力 / 缺段等待与源恢复 / 暂停回退离线补做
```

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
| 按发布和轮次查询每次传段结果，区分新落盘/接收端已有/明确失败/待确认 | 控制端交付台账 `src/control/DeliveryLedger.ts`：每轮 `round-<n>.json` 记录每次交付；状态 `new/duplicate/failed/pending`；`GET /api/releases/:id/rounds/:round` | 场景 6 |
| 接收端落盘后回执丢失 → 结果待确认；控制端与节点重启后重连补记到原轮 | 接收端落盘即写本地回执 `receipts.jsonl`（含 deliveryId+round）；调度方未收到回执记 `pending`，心跳/重连上报 `POST /api/delivery-receipts` 由控制端补记原轮 | 场景 6（回执丢失 + 双端重启） |
| 同一段后续交付、重复命中、损坏补传各自记录；旧轮结论不变 | 每条交付按 (接收节点,分段) 独立 attempt；仅 `pending` 可被回执改写，已确认 `new/duplicate/failed` 保持不变；`POST /api/releases/:id/redeliver` | 场景 6 |
| 节点离线仍可查已确认结果；查询读取量只随目标轮记录量增长 | 台账已在控制端落盘；查询只读目标轮单个文件，`read.files/records` 反映实际读取量 | 场景 6（节点全离线查询 + 读取量断言） |
| 本地故障夹具 + 启动说明 + 一条测试命令 | `scripts/fault-fixture.ts`、`scripts/start-demo.sh`、本 README、`npm test` | — |

### 等速两轮接力的确定性调度（测试实际输出）

初始（源端关停时）：`l1={段0}`、`l2={段1}`（两段等大，合为整包）；`c1/c2/c3=∅`。

| 轮次 | 传输（每发送者最多一段；接收方可多收） | 轮后库存 |
| --- | --- | --- |
| 第 1 轮 | `l1→c1#0`、`l2→c2#1`（分散播种，避免一个节点拿全段） | `c1={0}`、`c2={1}` |
| 第 2 轮 | `c1→c2#0`、`c2→c1#1`、`l1→c3#0`、`l2→c3#1` | **`c1/c2/c3` 均为 `{0,1}`，全部 ready** |
| 第 3 轮（后批） | `c1→l1#1`、`c2→l2#0` | `l1/l2` 收齐 |

轮次模型：传一段计一轮；一轮内不同发送者并发、同一发送者仅一段；一个接收者可在同一轮从多个对端收段（`c3` 在第 2 轮同时收两段）。
夹具给每段加 12~25ms 固定等速延迟（`transferDelayMs`），逻辑轮数与墙钟时间都会打印。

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
    NodeStore.ts           # 节点文件存储：state.json、segments/、packs/、quarantine/、receipts.jsonl
    NodeAgent.ts           # 节点 Agent：收包/组装/接力/落盘回执/决策状态机/启用/回退/校验 HTTP 入口
    main.ts                # 节点进程入口（--id/--port/--data-dir/--control-url）
  control/
    ControlStore.ts        # 控制端持久化：releases/、decisions/、registry.json、事件日志
    DeliveryLedger.ts      # 交付台账：按发布+轮次持久化每次传段结果（new/duplicate/failed/pending）+回执补记
    ControlServer.ts      # 控制端 HTTP API、批次闸门、决策投递/回执、发布源分段、轮次结果查询
    main.ts                # 控制端进程入口（--port/--data-dir）
  source/SourceServer.ts   # 维护窗口规则源（可在线/断源/恢复，记录分段请求）
  relay/
    planner.ts             # 单轮最优接力规划（发送者容量约束 + 缺/损需求 + 批次优先级）
    RelayRunner.ts         # 轮次执行：拉实况 → 规划 → 并发 P2P 传输 → 报告
  harness/ClusterHarness.ts# 本地故障夹具装配器（真实 HTTP、临时目录、停/重启、损坏注入）
scripts/
  fault-fixture.ts         # 故障夹具演练（npm run fixture）
  submit-example.ts        # 向手动集群提交演示包并分发
  start-demo.sh / stop-demo.sh
test/acceptance.ts         # 验收测试（npm test）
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
  registry.json                 # 节点 id → baseUrl
  releases/<releaseId>.json     # 发布聚合：清单、批次、各节点最近上报、最近接力视图
  decisions/<releaseId>.json    # 决策序列（seq、类型、目标、每节点投递确认状态）
  packages/<releaseId>.pack.bin # 提交时留存的整包（控制端可作发布源）
  deliveries/<releaseId>/index.json      # 交付台账索引：每轮摘要计数 + 每(接收节点,分段)尝试计数
  deliveries/<releaseId>/round-<n>.json  # 该轮全部交付记录（new/duplicate/failed/pending、attempt、来源、补记时间）
  control-events.jsonl          # 审计事件
<dataDir>/nodes/<nodeId>/
  node.json  state.json         # 配置 + 全部发布状态（have/corrupt/phase/版本水位/决策 seq）
  packs/<version>.pack.json     # 不可变规则包快照（基线 + 目标版；回退的本地锚点）
  segments/<releaseId>/seg-<i>.bin + seg-<i>.meta.json
  quarantine/<releaseId>/...    # 哈希不符被隔离的损坏分段
  receipts.jsonl                # 落盘回执（deliveryId/releaseId/round/outcome/sha256/persistedAt；重连补记原轮）
  events.jsonl
```

所有状态写入采用“临时文件 + rename”原子替换；决策与事件追加 JSONL。
测试集群默认使用系统临时目录 `mkdtemp`（输出中会打印路径），夹具使用 `.data/fixture/`，演示使用 `.data/demo/`。

### 按发布 + 轮次查询传段结果（场景 6）

```bash
# 某一轮：新落盘 / 接收端已有 / 明确失败 / 待确认 计数 + 每条记录
curl -s http://127.0.0.1:8787/api/releases/$RID/rounds/1 | jq .query.counts,.query.records

# 该发布各轮摘要（只读 index.json）
curl -s http://127.0.0.1:8787/api/releases/$RID/delivery-rounds | jq .rounds

# 同一段的后续交付（重复命中/重放），单独成条记入指定轮
curl -s -X POST http://127.0.0.1:8787/api/releases/$RID/redeliver \
  -H 'content-type: application/json' \
  -d '{"from":"c1","to":"c2","index":0,"round":2,"reason":"replay"}'
```

- 状态语义：`new` 新落盘、`duplicate` 接收端已有、`failed` 明确失败、`pending` 待确认。
- 接收端**校验并落盘后立即写本地回执**；调度方未收到回执时该条为 `pending`。
- 回执丢失时结果保持 `pending`，控制端与节点即使都重启，节点重连（心跳）时上报
  `POST /api/delivery-receipts` 把真实结果**补记到原轮**（`outcomeSource=receiver-receipt`）。
- 同一段的后续交付/重复命中/损坏补传各自按 attempt 成条；**已确认的旧轮结论保持不变**（仅 `pending` 可被回执改写）。
- 台账在控制端落盘，节点离线仍可查询；单轮查询只读该轮一个文件，读取量随目标轮记录量增长。

## 故障注入方式（夹具已内置，也可手动复现）

- **断源**：`SourceServer.setOnline(false)`（分段接口 503）或直接关闭源进程；恢复 `setOnline(true)`。
- **分段损坏**：改写 `nodes/<id>/segments/<rid>/seg-<i>.bin` 首字节后重启节点，启动巡检隔离并标记 `corrupt`，下一轮只补该段。
- **节点离线**：停止节点进程；期间下发的决策在控制端为 `pending`；重启后节点心跳自动拉取并按序应用（离线补做回退）。
- **控制端失联本地回退**：关闭控制端后直接 `POST http://<node>/agent/releases/<rid>/local-rollback`，节点凭本地基线快照切回。
- **并发外传**：同时向同一节点的 `/agent/relay/send` 发两个请求，出站互斥保证串行（验收场景 1 末有断言）。
- **回执丢失**：`RelayRunner.runRound(..., { simulateReceiptLoss: true })` 或 `redeliver` 传 `simulateReceiptLoss`，
  接收端校验落盘并写本地回执后丢弃回程回执，该条保持 `pending`，重连后补记（验收场景 6）。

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
