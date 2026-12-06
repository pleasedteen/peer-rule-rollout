import type { BatchSpec, DecisionRecord, Manifest, NodeReleaseState, NodeSnapshot, ValidateInput, ValidateResult } from './types';

/** 控制端 -> 节点：下发发布（清单 + 批次归属，不含分段字节） */
export interface AssignReleaseDto {
  releaseId: string;
  version: string;
  manifest: Manifest;
  batch: BatchSpec;
  reason?: string;
  /** 发布配置的维护窗口上游（节点续拉缺失段时使用） */
  sourceUrl?: string;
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

export interface AckDecisionRequest {
  nodeId: string;
  seq: number;
  applied: boolean;
  restoredVersion?: string;
  error?: string;
}

export interface SubmitReleaseDto {
  /** 可选：演练/外部编排指定稳定 releaseId（不传则控制端生成） */
  releaseId?: string;
  version: string;
  pack: import('./types').RulePack;
  segmentSize?: number;
  batches: BatchSpec[];
  sourceUrl?: string;
  reason?: string;
  /** 提交即启用控制端后台自动接力（断源后无需逐轮手动驱动） */
  relayAuto?: boolean;
  relayIntervalMs?: number;
}

export interface RelayAutoRequest {
  enabled: boolean;
  intervalMs?: number;
}

export interface RelayRoundRequest {
  /** 可选：指定轮次号（默认由控制端按持久化水位递增） */
  round?: number;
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
