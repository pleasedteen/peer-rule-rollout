# 园区设备接入服务 · 规则包分批发布中间件（TypeScript + Node.js）

面向园区设备接入校验规则的**分批发布、断源接力、暂停/回退**本地中间件。
控制端负责提交规则包、指定目标服务与批次顺序、展示各节点收包进度和实际生效版本；
节点把已校验并落盘的分段在同伴间接力，续传只补缺失/损坏段；
全部基于 Node.js 内置 `http` 与本地文件持久化（原子 JSON / JSONL + 分段文件 + 规则包快照），**无运行时第三方依赖**。

## 一条命令演练（题目要求的 80 秒离线全流程）

```bash
npm run drill        # = bash scripts/drill-offline.sh：先 tsc 构建，再用真实多进程演练
```

- **一条本地离线命令**，本机实测约 **11~14 秒**（演练自身计时，红线 80 秒；脚本内设 72s 硬看门狗），
  结尾打印 `检查 59 项，失败 0 项` 与 `DRILL_RESULT: PASS —— 断源/等待/同伴补段(含挂起竞态单赢)/控制端重启续接/按批逐台启用全部演练通过`。
- 它严格按下方“手动启动与接口体验”的启动方式，用 `child_process` 独立拉起**真实 OS 进程**：
  1 个控制端（`dist/src/control/main.js`）、1 个带故障管控口的维护窗口上游（`dist/src/source/main.js`）、
  5 个节点（`c1/c2/c3` 当前批、`l1/l2` 后批），全部 loopback HTTP + 独立数据目录；
  演练中真实 `SIGTERM`/重启 l2、c2 与控制端进程，结束自动清理且不留孤儿进程。
- 数据与日志保留在 `.data/drill/`（`control/`、`nodes/<id>/`、`logs/*.log`、`control/control-events.jsonl`），可事后核验。
- 可用 `DRILL_HANG_MS=2000 npm run drill` 把上游挂起时长压到 2s 做竞态压力复跑（已连续多轮通过）。

演练时间线与题目逐条对应（脚本 `scripts/drill-offline.ts`，59 项断言）：

| 阶段 | 注入/操作 | 验证 |
| --- | --- | --- |
| 1-2 | 独立启动控制端/上游/5 节点；提交带 `sourceUrl` 维护窗口上游的 4 段发布，两批次 | 进程健康、全部注册、同一 4 段清单下发 |
| 3 | 维护窗口内播种：后批 `l1` 提前持 `#0`、`l2` 提前持唯一 `#3`；`c1={0,1}`、`c2={2}`、`c3={0,1,2}` | 后批提前收包；`seg-*.meta.json` 含 sha256/来源 |
| 4 | 上游 `offline`（503）并停止唯一 `#3` 副本 l2；武装控制端后台自动接力 | 详情 `relayStatus.unfulfillable=[…#3 no-holder]`（HTTP 与落盘 JSON 均可查）；自动轮次自主推进并直传 `#0/#1/#2`；c1/c2/c3 同一输入仍 `allow` 基线版 |
| 5 | 上游对 c3 的 `#3` 请求切 `hang`（挂起 8s）；重启 l2（原数据目录携已验 `#3` 重现） | 自动接力 `l2→c3#3` 在**上游响应前**落盘：peer 元数据时间戳早于源响应；c3 `#3` 仅一条 `segment-received` 提交；迟到 source 响应判重让位（`segment-route-duplicate` 事件），meta 获胜路由始终 `peer` |
| 6 | 上游恢复 `online` | 同一 `releaseId` 全量续拉，4 段全部 `skipped`、零重复下载；控制端始终只有 1 个发布 |
| 7 | 改写 c2 `seg-2` 首字节 → 重启 c2（巡检隔离进 `quarantine/`）→ 重启控制端进程（同端口同数据目录） | 控制端恢复原发布/`relayAuto` 开关/轮次水位（32→33）并自动重新武装；`control-events.jsonl` 中重启后首轮即 `c1→c2#2 reason=corrupt ok`；c2 恢复 ready；已验 `c2#0` 的 `receivedAt` 不变（只补坏段）；c3 的 peer `#3` 仍在 |
| 8 | 先尝试启用后批 l1 | 控制端批次闸门 `409 batch-gate`；随后 c1/c2/c3 **逐台**启用，每台用同一输入实测 `allow→deny(min-firmware-2)`；再逐台启用 l1/l2；回归输入仍 allow | 控制端详情与 5 节点校验入口的**实际生效结果**一致（全部 `enabled` + 目标版本 + deny） |

## 自动化验收与故障夹具

```bash
npm install        # 仅安装 typescript / @types/node 两个开发依赖（已装好可跳过）
npm test           # = tsc 构建 + node dist/test/acceptance.js
npm run fixture    # 重建 .data/fixture 并演练：等速接力 / 缺段等待与源恢复 / 暂停回退离线补做
```

`npm test` 会在本机用真实 loopback HTTP 服务拉起 5+ 个节点与控制端，跑完 **6 组场景、104 项断言**，
正常约 **3~6 秒**给出中文可读结果，结尾打印 `RESULT: PASS —— 全部验收项通过`。
测试进程自身耗时也会打印，并以 80 秒为预算红线。场景 6 专门覆盖控制端内置自动接力、
上游挂起竞态的同段单赢仲裁与控制端重启后自动恢复武装。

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
| 断源后未收齐节点把**已校验并落盘**分段传给同伴 | 节点间直推 `PUT /agent/segments/:rid/:i`（sha256+长度校验、原子落盘）；调度器只规划、数据面 P2P；控制端内置 `RelaySupervisor` 后台自动轮次（`POST /api/releases/:id/relay/auto` 武装，开关持久化、重启自愈） | 场景 1/6、`npm run drill` 阶段 4-5 |
| 断源时**自动**接力、无需逐轮手动驱动 | 控制端进程内 `src/relay/RelaySupervisor.ts` 按节拍跑 `RelayRunner`；同一发布在途轮次互斥、轮次水位持久化递增；演练脚本只武装一次 | 场景 6、`scripts/drill-offline.ts` |
| 上游请求仍挂着时，新同伴副本抢先补段；同一节点同段同时只收一路 | 上游源支持 `hang` 模式（`POST /admin/mode` 延迟应答 + 请求时间线）；节点 `ingestSegment` 状态锁串行提交 + 哈希校验 + 重复/让位仲裁（meta 获胜路由不可覆盖，`segment-route-duplicate` 事件）；规划器每 `(节点,段)` 每轮至多一次、不可达节点旧库存不算可用副本 | 场景 6、`npm run drill` 阶段 5 |
| 没有可用副本时，发布详情显示等待 | `unfulfillable[reason=no-holder]` 写入轮次报告与控制端 `relayStatus`（含每段 `reason`）并持久化；节点 `phase=collecting`、校验仍走基线快照；控制端 `control-events.jsonl` 留 `relay-round` 审计 | 场景 2/6、`npm run drill` 阶段 4 |
| 未收齐节点继续使用旧规则 | 同输入校验返回基线 `rules-v1-2026-11-01` allow；启用前 `activeVersion` 不变 | 场景 1/2/6、`npm run drill` 阶段 4 |
| 来源恢复后自动续跑原发布 | 同一 `releaseId`、同一数据目录；节点源拉取跳过完好段（带超时）；自动接力不中断 | 场景 2、`npm run drill` 阶段 6 |
| 续传只补缺失或损坏分段 | 规划器按 `have/corrupt` 生成需求；接收端幂等；启动巡检隔离损坏段；源端拉取跳过完好段；控制端重启后轮次按 `corrupt` 原因只补坏段（审计事件可查） | 场景 2/3、`npm run drill` 阶段 7 |
| 每服务同时最多向一个对端传包，留资源给校验 | 节点级出站互斥锁（同一时刻一个外传任务）+ 规划器每发送者每轮至多一段；校验入口独立无锁 | 场景 1 并发外传断言 |
| 当前批逐台启用；后批提前收包；前批全部实际生效后才切换 | `POST /api/releases/:id/enable {nodeId}` 逐台；控制端按 `batch.order` 实时校验前批所有节点 `phase=enabled & effectiveVersion=目标版本`，否则 409 `batch-gate`；批次只门控启用不门控收包 | 场景 1/6、`npm run drill` 阶段 8 |
| 以节点实际生效结果为准 | 每次启用后用同一输入直调节点 `POST /agent/validate` 比对 `version/decision/ruleId`；控制端详情的 `effectiveVersion` 来自实时节点状态 | 全部场景、`npm run drill` 阶段 8 |
| 等速场景：两轮后当前批三节点全部 ready 并完成切换 | 确定性轮次规划器 `src/relay/planner.ts`（DFS 最优 + 大规模贪心兜底），实际调度见下表 | 场景 1 |
| 暂停以节点确认收到决定为界；确认后可继续收包，恢复后才能切 | 决策带单调 seq，控制端推送并以节点回执写 `delivery.confirmed`；节点 `paused` 持久化，启用返回 409 `paused`；收包/接力不受影响 | 场景 4 |
| 回退确认后恢复并保持发布前规则；失联也能本地切回，无需重写整包 | 节点启动即写基线不可变快照 `packs/<version>.pack.json`；回退只切换 active 指针；`POST /agent/releases/:id/local-rollback` 不依赖控制端 | 场景 5 |
| 离线节点重连补做回退 | 决策日志持久化；节点心跳拉取 `decisions/pending?since=<seq>` 按序应用并 ack | 场景 5（真实停进程+重启） |
| SQLite 或本地文件持久化；控制端/服务重启接续 | 原子 JSON 状态 + JSONL 事件 + 分段文件；验收场景 3 重启控制端与节点、场景 5 离线重连、场景 6 控制端重启自愈；`npm run drill` 真实进程重启 | 场景 3/5/6、`npm run drill` |
| 本地故障夹具 + 启动说明 + 一条测试命令 | **`npm run drill`（真实多进程 80s 内全流程）**、`scripts/fault-fixture.ts`、`scripts/start-demo.sh`、本 README、`npm test` | — |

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
    NodeStore.ts           # 节点文件存储：state.json、segments/、packs/、quarantine/
    NodeAgent.ts           # 节点 Agent：收包/组装/接力/决策状态机/启用/回退/校验 HTTP 入口
    main.ts                # 节点进程入口（--id/--port/--data-dir/--control-url）
  control/
    ControlStore.ts        # 控制端持久化：releases/、decisions/、registry.json、事件日志
    ControlServer.ts      # 控制端 HTTP API、批次闸门、决策投递/回执、发布源分段、自动接力路由
    main.ts                # 控制端进程入口（--port/--data-dir/--relay-interval-ms）
  source/
    SourceServer.ts        # 维护窗口规则源：online/offline/hang 三模式、管控口、请求时间线
    main.ts                # 规则源独立进程入口（--pack-file/--segment-size/--release-id）
  relay/
    planner.ts             # 单轮最优接力规划（发送者容量约束 + 缺/损需求 + 批次优先级）
    RelayRunner.ts         # 轮次执行：拉实况（不可达节点旧库存不算副本）→ 规划 → 并发 P2P 传输 → 报告/审计
    RelaySupervisor.ts     # 控制端内置后台自动接力：节拍轮次、在途互斥、轮次水位、重启按持久化开关自愈
  harness/ClusterHarness.ts# 本地故障夹具装配器（真实 HTTP、临时目录、停/重启、损坏注入）
scripts/
  drill-offline.ts         # ★ 一条命令演练编排：spawn 真实进程，断源/等待/挂起竞态/重启续接 59 项检查
  drill-offline.sh         # ★ npm run drill 入口（构建 + 运行 + 进程兜底清理）
  fault-fixture.ts         # 故障夹具演练（npm run fixture）
  submit-example.ts        # 向手动集群提交演示包并分发
  start-demo.sh / stop-demo.sh
test/acceptance.ts         # 验收测试 6 场景 104 项（npm test）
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
  control-events.jsonl          # 审计事件
<dataDir>/nodes/<nodeId>/
  node.json  state.json         # 配置 + 全部发布状态（have/corrupt/phase/版本水位/决策 seq）
  packs/<version>.pack.json     # 不可变规则包快照（基线 + 目标版；回退的本地锚点）
  segments/<releaseId>/seg-<i>.bin + seg-<i>.meta.json
  quarantine/<releaseId>/...    # 哈希不符被隔离的损坏分段
  events.jsonl
```

所有状态写入采用“临时文件 + rename”原子替换；决策与事件追加 JSONL。
测试集群默认使用系统临时目录 `mkdtemp`（输出中会打印路径），夹具使用 `.data/fixture/`，演示使用 `.data/demo/`。

## 故障注入方式（夹具已内置，也可手动复现）

- **断源**：`SourceServer.setOnline(false)`（分段接口 503）、`POST /admin/mode {"mode":"offline"}` 或直接关闭源进程；恢复 `setOnline(true)` / `{"mode":"online"}`。
- **上游请求挂起竞态**：`POST <source>/admin/mode {"mode":"hang","hangMs":8000,"hangIndexes":[3]}`，源端接受 `GET /segments/3` 但延迟应答；`GET /admin/state` 返回每请求到达/响应时间戳与在途列表。`npm run drill` 阶段 5 用它证明同伴副本能在上游响应前补齐、同段单赢。
- **自动接力开关**：`POST http://127.0.0.1:8787/api/releases/<rid>/relay/auto {"enabled":true}` 武装控制端后台轮次（持久化，控制端重启自动恢复）；`POST /api/releases/<rid>/relay` 可立即手动跑一轮；详情 `relayStatus` 含每轮传输 `reason` 与 `unfulfillable` 等待列表，`control-events.jsonl` 另有逐轮 `relay-round` 审计。
- **分段损坏**：改写 `nodes/<id>/segments/<rid>/seg-<i>.bin` 首字节后重启节点，启动巡检隔离并标记 `corrupt`，下一轮只补该段。
- **节点离线**：停止节点进程；期间下发的决策在控制端为 `pending`；重启后节点心跳自动拉取并按序应用（离线补做回退）。
- **控制端失联本地回退**：关闭控制端后直接 `POST http://<node>/agent/releases/<rid>/local-rollback`，节点凭本地基线快照切回。
- **并发外传**：同时向同一节点的 `/agent/relay/send` 发两个请求，出站互斥保证串行（验收场景 1 末有断言）。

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
