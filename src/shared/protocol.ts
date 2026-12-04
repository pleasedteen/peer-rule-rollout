import type { BatchSpec, DecisionRecord, Manifest, NodeReleaseState, NodeSnapshot, ValidateInput, ValidateResult } from './types';

/** 控制端 -> 节点：下发发布（清单 + 批次归属，不含分段字节） */
export interface AssignReleaseDto {
  releaseId: string;
  version: string;
  manifest: Manifest;
  batch: BatchSpec;
  reason?: string;
}

export interface AssignReleaseResponse {
  ok: boolean;
  state: NodeReleaseState;
}

export interface SegmentIngestHeaders {
  'x-release-id'?: string;
  'x-segment-index'?: string;
  'x-segment-sha256'?: string;
  'x-segment-size'?: string;
}

export interface IngestSegmentResponse {
  ok: boolean;
  releaseId: string;
  index: number;
  duplicate?: boolean;
  sha256: string;
  ready: boolean;
  phase: NodeReleaseState['phase'];
  have: number[];
}

export interface FetchSourceRequest {
  sourceBaseUrl: string;
  releaseId: string;
  indexes?: number[];
}

export interface RelaySendRequest {
  toBaseUrl: string;
  releaseId: string;
  index: number;
}

export interface RelaySendResponse {
  ok: boolean;
  from: string;
  to: string;
  index: number;
  status: number;
  receiver?: IngestSegmentResponse;
  error?: string;
}

export interface EnableReleaseResponse {
  ok: boolean;
  releaseId: string;
  effectiveVersion: string;
  phase: NodeReleaseState['phase'];
}

export interface LocalRollbackResponse {
  ok: boolean;
  releaseId: string;
  restoredVersion: string;
  phase: NodeReleaseState['phase'];
}

export interface ValidateRequest {
  input: ValidateInput;
}

export interface RegisterNodeRequest {
  nodeId: string;
  baseUrl: string;
}

export interface HeartbeatRequest {
  baseUrl: string;
  snapshot: NodeSnapshot;
}

/** 节点向控制端回执：applied 表示该决定已被节点真实执行（暂存未执行时为 false） */
export interface AckDecisionRequest {
  nodeId: string;
  seq: number;
  applied: boolean;
  /** 节点执行该决定的时刻（重复投递时保持原值） */
  appliedAt?: string;
  /** 执行后节点的发布阶段 */
  phase?: import('./types').NodePhase;
  /** 回退时实际恢复到的版本（只补回执时也必须原样带回） */
  restoredVersion?: string;
  error?: string;
}

/** 节点对一条决策的应用结果（推送响应 / 拉取回执共用） */
export interface ApplyDecisionResponse {
  ok: true;
  /** 请求的决定是否已执行（含此前已执行过的重复投递）；false=暂存待前序 */
  applied: boolean;
  alreadyApplied?: boolean;
  /** 请求决定对应的持久化执行结果 */
  outcome?: import('./types').AppliedDecisionOutcome;
  /** 因补齐前序而顺带按序执行的其他决定（控制端据此逐条确认） */
  flushed: import('./types').AppliedDecisionOutcome[];
  phase: import('./types').NodePhase;
  restoredVersion?: string;
}

export interface SubmitReleaseDto {
  version: string;
  pack: import('./types').RulePack;
  segmentSize?: number;
  batches: BatchSpec[];
  sourceUrl?: string;
  reason?: string;
}

export interface EnableNodeRequest {
  nodeId: string;
}

export interface DecisionRequest {
  type: DecisionRecord['type'];
  targetNodeId?: string;
  batchId?: string;
  reason?: string;
}

export interface ControlReleaseDetail {
  release: import('./types').ReleaseRecord;
  decisions: DecisionRecord[];
  nodeStates: Record<string, NodeReleaseState>;
  registry: Record<string, { nodeId: string; baseUrl: string; lastSeenAt: string }>;
}

export type ValidateEndpointResponse = ValidateResult & { ok: true };
