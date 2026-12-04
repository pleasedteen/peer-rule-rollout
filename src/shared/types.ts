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
  /** 已按序应用到的控制端决策序号（连续水位，只增不减） */
  lastDecisionSeq: number;
  /** 已实际执行决策的结果日志（按 seq 持久化）：重复投递/重启后补回执的事实来源 */
  decisionLog?: Record<string, AppliedDecisionOutcome>;
  /** 乱序到达、尚缺前序而未执行的决定：按 seq 暂存，前序补齐后按序生效 */
  stagedDecisions?: Record<string, DecisionRecord>;
  /** 暂停前所处阶段，恢复时原样还原（已启用节点暂停后再恢复仍是已启用） */
  phaseBeforePause?: NodePhase;
  rollbackSeq?: number;
  rollbackSource?: 'decision' | 'local';
  lastError?: string;
  updatedAt: string;
}

/** 节点对一条决策的真实执行结果（持久化，用于重复投递与丢失回执后的补回执） */
export interface AppliedDecisionOutcome {
  seq: number;
  type: DecisionType;
  appliedAt: string;
  phase: NodePhase;
  /** 回退决策当时实际恢复到的版本；暂停/恢复为空 */
  restoredVersion?: string;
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
  /** 节点实际执行该决定的时刻（接收回执时原样记录，重复投递不刷新） */
  appliedAt?: string;
  appliedSeq?: number;
  /** 回退决定执行后实际恢复到的版本（重复送达/补回执时保持原值） */
  restoredVersion?: string;
  /** 节点执行后的发布阶段（暂停/恢复/回退的真实结果） */
  phase?: NodePhase;
  error?: string;
}

export interface DecisionRecord {
  /** 发布内全局决策序号（仅作唯一标识与审计） */
  seq: number;
  /**
   * 该目标节点专属的下发序号：同一节点上的决定按此严格递增。
   * 节点据此识别乱序到达（缺少前序时暂存，前序补齐后按序生效）。
   */
  targetSeq?: number;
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
  reason: 'missing' | 'corrupt';
}

export interface RoundReport {
  round: number;
  planned: PlannedTransfer[];
  executed: ExecutedTransfer[];
  unfulfillable: UnfulfillableNeed[];
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  roundMs?: number;
}

export interface ExecutedTransfer extends PlannedTransfer {
  ok: boolean;
  duplicate?: boolean;
  sha256?: string;
  ready?: boolean;
  error?: string;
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
  transfers: { from: string; to: string; index: number; ok: boolean; error?: string }[];
  unfulfillable: UnfulfillableNeed[];
}
