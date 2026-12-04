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
  /** 本次落盘结果（new=新落盘，duplicate=接收端已有）；接收端会写本地回执 */
  outcome?: 'new' | 'duplicate';
  sha256: string;
  ready: boolean;
  phase: NodeReleaseState['phase'];
  have: number[];
  /** 本次接收对应的回执 id（发送端将其关联到原轮交付记录） */
  deliveryId?: string;
  persistedAt?: string;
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
  /** 控制端本轮已分配待确认的交付记录 id（接收端写入回执，用于回执丢失后补记） */
  deliveryId?: string;
  /** 本轮轮次号（写入回执，重连后补记到原轮） */
  round?: number;
  /** 交付原因（missing/corrupt/replay），控制端台账按此分类 */
  reason?: 'missing' | 'corrupt' | 'replay';
  /** 故障注入：接收端已落盘后丢弃回执（模拟回执丢失，结果保持待确认） */
  simulateReceiptLoss?: boolean;
}

export interface RelaySendResponse {
  ok: boolean;
  from: string;
  to: string;
  index: number;
  status: number;
  receiver?: IngestSegmentResponse;
  /** 发送端对本次交付的即时判定 */
  outcome?: 'new' | 'duplicate' | 'pending' | 'failed';
  deliveryId?: string;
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

export interface DecisionRequest {
  type: DecisionRecord['type'];
  targetNodeId?: string;
  batchId?: string;
  reason?: string;
}

/** 节点 -> 控制端：批量上报已落盘回执，控制端据此把待确认结果补记到原轮 */
export interface ReceiptSyncRequest {
  nodeId: string;
  receipts: import('./types').DeliveryReceipt[];
}

export interface ReceiptSyncResponse {
  ok: boolean;
  accepted: string[];
  backfilled: string[];
}

export interface ControlReleaseDetail {
  release: import('./types').ReleaseRecord;
  decisions: DecisionRecord[];
  nodeStates: Record<string, NodeReleaseState>;
  registry: Record<string, { nodeId: string; baseUrl: string; lastSeenAt: string }>;
}

export type ValidateEndpointResponse = ValidateResult & { ok: true };
