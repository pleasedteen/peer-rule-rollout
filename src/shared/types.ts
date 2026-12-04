// 共享领域类型：规则包、分段清单、批次、节点发布状态、控制端决策。

export type DecisionType = 'pause' | 'resume' | 'rollback';

/** 规则校验入口的输入（园区设备接入上报 / 鉴权请求） */
export interface ValidateInput {
  deviceId?: string;
  firmware?: string;
  deviceType?: string;
  siteId?: string;
  payload?: unknown;
  [key: string]: unknown;
}

export interface RuleViolation {
  ruleId: string;
  message: string;
  field?: string;
}

export interface ValidateResult {
  decision: 'allow' | 'deny';
  version: string;
  releaseId?: string;
  violations: RuleViolation[];
  evaluatedAt: string;
}

export type RuleKind =
  | 'required'
  | 'maxLength'
  | 'prefixDeny'
  | 'minFirmware'
  | 'containsDeny';

export interface Rule {
  id: string;
  kind: RuleKind;
  field: string;
  value?: string | number;
  message: string;
}

/** 规则包：控制端提交、分段传输、节点组装后按此执行校验 */
export interface RulePack {
  format: 'park-access-rules/v1';
  version: string;
  releasedAt: string;
  rules: Rule[];
  /** 夹具用于把包体精确补成整数个等长分段 */
  padding?: string;
}

export interface SegmentMeta {
  index: number;
  size: number;
  sha256: string;
}

export interface Manifest {
  releaseId: string;
  version: string;
  packSha256: string;
  segmentSize: number;
  segmentCount: number;
  segments: SegmentMeta[];
  createdAt: string;
}

export interface BatchSpec {
  id: string;
  order: number;
  nodeIds: string[];
  label?: string;
}

/** 控制端提交发布的请求体 */
export interface SubmitReleaseRequest {
  version: string;
  pack: RulePack;
  segmentSize?: number;
  batches: BatchSpec[];
  sourceUrl?: string;
  reason?: string;
}

/** 节点上单个发布的状态（节点本地持久化，是收包/生效事实来源） */
export type NodePhase =
  | 'collecting' // 尚未收齐
  | 'ready' // 分段齐、校验通过、已组装，等待逐台启用
  | 'enabled' // 目标版本已实际生效
  | 'paused' // 已确认暂停决定（仍可继续收包，禁止切新版）
  | 'rolled-back'; // 已确认回退 / 本地回退，恢复发布前规则

export interface NodeReleaseState {
  releaseId: string;
  nodeId: string;
  batchId: string;
  batchOrder: number;
  manifest: Manifest;
  /** 已校验并落盘的分段下标 */
  have: number[];
  /** 启动/发送前校验发现损坏的分段下标 */
  corrupt: number[];
  /** 整包已组装且 packSha256 校验通过 */
  ready: boolean;
  /** 当前实际生效的规则版本 */
  effectiveVersion: string;
  /** 本次发布前的规则版本（回退目标，本地保留不可变快照） */
  preReleaseVersion: string;
  targetVersion: string;
  /** 是否已确认暂停决定 */
  paused: boolean;
  phase: NodePhase;
  /** 已按序应用到的控制端决策序号 */
  lastDecisionSeq: number;
  rollbackSeq?: number;
  rollbackSource?: 'decision' | 'local';
  lastError?: string;
  updatedAt: string;
}

export interface NodeSnapshot {
  nodeId: string;
  activeVersion: string;
  activePackSha256: string;
  releases: Record<string, NodeReleaseState>;
}

export interface DecisionDelivery {
  status: 'pending' | 'confirmed' | 'failed';
  confirmedAt?: string;
  appliedSeq?: number;
  restoredVersion?: string;
  error?: string;
}

export interface DecisionRecord {
  seq: number;
  releaseId: string;
  type: DecisionType;
  /** 目标节点（批次决定会展开成每节点一条记录） */
  targetNodeId: string;
  batchId?: string;
  reason?: string;
  createdAt: string;
  delivery: Record<string, DecisionDelivery>;
}

/** 控制端持久化的发布聚合 */
export interface ReleaseRecord {
  releaseId: string;
  version: string;
  packSha256: string;
  manifest: Manifest;
  batches: BatchSpec[];
  createdAt: string;
  sourceUrl?: string;
  reason?: string;
  status: 'active' | 'rolled-back';
  /** 节点最近一次心跳/上报的状态快照 */
  reported: Record<string, NodeReleaseState>;
  /** 最近一轮接力调度结果（含等待补齐列表） */
  relayStatus?: RelayStatusView;
}

export interface RegisteredNode {
  nodeId: string;
  baseUrl: string;
  registeredAt: string;
  lastSeenAt: string;
}

export interface PlannedTransfer {
  from: string;
  to: string;
  index: number;
  /** missing=补缺段；corrupt=损坏补传；replay=同一段的再次交付（重复命中演练） */
  reason: 'missing' | 'corrupt' | 'replay';
}

/**
 * 单次传段交付的结果：
 *  - new        新落盘：接收端此前没有该段，本次已校验落盘（回执已确认）
 *  - duplicate  接收端已有：接收端已持有一致分段，本次幂等命中
 *  - failed     明确失败：发送端/接收端明确报告失败（无副本、哈希不符、节点不可达等）
 *  - pending    待确认：接收端可能已落盘，但回执未到达调度方；等待接收端回执补记
 */
export type DeliveryOutcome = 'new' | 'duplicate' | 'failed' | 'pending';

export interface DeliveryCounts {
  new: number;
  duplicate: number;
  failed: number;
  pending: number;
}

/** 控制端按“发布 + 轮次”持久化的单条传段记录 */
export interface DeliveryRecord {
  deliveryId: string;
  releaseId: string;
  round: number;
  /** 对同一 (接收节点, 分段) 的第几次交付（从 1 起，后续交付/重复命中各自递增） */
  attempt: number;
  from: string;
  to: string;
  index: number;
  reason: 'missing' | 'corrupt' | 'replay';
  status: DeliveryOutcome;
  /** 结果来源：sender-response=调度即时确认；receiver-receipt=接收端回执补记 */
  outcomeSource?: 'sender-response' | 'receiver-receipt';
  duplicate?: boolean;
  ready?: boolean;
  sha256?: string;
  error?: string;
  startedAt: string;
  confirmedAt?: string;
  /** 由接收端回执补记到原轮的时间（与 confirmedAt 同刻，单独保留便于审计） */
  backfilledAt?: string;
  /** 接收端回执中记录的落盘时间 */
  receiptAt?: string;
}

export interface DeliveryRoundRecord {
  releaseId: string;
  round: number;
  records: DeliveryRecord[];
  updatedAt: string;
}

export interface DeliveryRoundIndexEntry {
  round: number;
  total: number;
  counts: DeliveryCounts;
  updatedAt: string;
}

/** 发布级交付台账索引：轮次摘要 + 每 (接收节点, 分段) 的交付尝试计数 */
export interface DeliveryIndex {
  releaseId: string;
  rounds: DeliveryRoundIndexEntry[];
  attemptsByTarget: Record<string, number>;
  updatedAt: string;
}

/** 接收端落盘回执：节点本地持久化，重连后上报控制端补记原轮 */
export interface DeliveryReceipt {
  deliveryId: string;
  releaseId: string;
  round: number;
  from: string;
  to: string;
  index: number;
  outcome: 'new' | 'duplicate';
  sha256: string;
  persistedAt: string;
  syncedAt?: string;
}

/** 按发布 + 轮次查询传段结果的返回体（read 反映本次查询读取量） */
export interface DeliveryRoundQuery {
  releaseId: string;
  round: number;
  counts: DeliveryCounts;
  total: number;
  records: DeliveryRecord[];
  read: { files: string[]; records: number };
}

export interface RoundReport {
  round: number;
  planned: PlannedTransfer[];
  executed: ExecutedTransfer[];
  unfulfillable: UnfulfillableNeed[];
  /** 本轮控制端交付台账摘要（新落盘/接收端已有/明确失败/待确认） */
  deliverySummary?: DeliveryCounts;
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  roundMs?: number;
}

export interface ExecutedTransfer extends PlannedTransfer {
  ok: boolean;
  /** 调度方的即时判定结果；ok=true 时为 new/duplicate，ok=false 时为 failed/pending */
  outcome?: DeliveryOutcome;
  duplicate?: boolean;
  sha256?: string;
  ready?: boolean;
  error?: string;
  /** 本轮交付记录 id（控制端按发布+轮次持久化） */
  deliveryId?: string;
  /** 接收端是否直接返回了回执；false 时结果保持 pending 等待回执补记 */
  receiptReceived?: boolean;
}

export interface UnfulfillableNeed {
  nodeId: string;
  index: number;
  reason: 'no-holder';
}

export interface ClusterCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

/** 控制端最近一轮接力调度的可观测快照（持久化，供运维查看等待/传输情况） */
export interface RelayStatusView {
  round: number;
  at: string;
  transfers: { from: string; to: string; index: number; ok: boolean; outcome?: DeliveryOutcome; error?: string }[];
  unfulfillable: UnfulfillableNeed[];
}
