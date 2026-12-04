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

export interface AckDecisionRequest {
  nodeId: string;
  seq: number;
  applied: boolean;
  restoredVersion?: string;
  error?: string;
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

/** 控制端：用已注册备用节点替换本发布某批次中“尚未启用”的旧目标（沿用发布/批次/清单） */
export interface SeatReplaceRequest {
  oldNodeId: string;
  standbyNodeId: string;
  reason?: string;
  /** 幂等键；重试原申请时原样携带。缺省由 release+batch+old+standby 确定性派生 */
  requestKey?: string;
}

/** 控制端：确认旧机可下线（必须先完成独有分段在替补侧的验真落盘） */
export interface SeatRetireRequest {
  handoverId?: string;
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
