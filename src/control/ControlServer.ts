import http from 'node:http';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ControlStore } from './ControlStore';
import { buildReleasePackage } from '../node/NodeStore';
import { HttpClient, readRawBody, sendJson, sendError, listenServer, closeServer } from '../shared/http';
import { writeFileAtomic } from '../shared/persistence';
import { newId, nowIso, sha256 } from '../shared/util';
import type {
  DecisionRecord,
  DecisionType,
  NodeReleaseState,
  RegisteredNode,
  ReleaseRecord,
  RoundReport,
  SeatHandover,
} from '../shared/types';
import type {
  AckDecisionRequest,
  ControlReleaseDetail,
  DecisionRequest,
  EnableNodeRequest,
  HeartbeatRequest,
  RegisterNodeRequest,
  SeatReplaceRequest,
  SeatRetireRequest,
  SubmitReleaseDto,
} from '../shared/protocol';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

export interface ControlServerOptions {
  dataDir: string;
  port?: number;
  host?: string;
  log?: (line: string) => void;
}

export interface AssignmentResult {
  nodeId: string;
  ok: boolean;
  error?: string;
}

export class ControlServer {
  readonly store: ControlStore;
  private server: http.Server | null = null;
  private client = new HttpClient(10_000);
  baseUrl = '';
  actualPort = 0;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: ControlServerOptions) {
    this.store = new ControlStore(opts.dataDir);
    this.log = opts.log ?? (() => {});
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.log(`[control] handler error: ${(err as Error).message}`);
        if (!res.headersSent) {
          const e = err as ApiError;
          sendError(res, e.status ?? 500, e.message, { code: e.code, ...(e.extra ?? {}) });
        } else {
          res.end();
        }
      });
    });
    this.actualPort = await listenServer(this.server, this.opts.port ?? 0, this.opts.host ?? '127.0.0.1');
    this.baseUrl = `http://127.0.0.1:${this.actualPort}`;
    this.store.event({ kind: 'control-started', baseUrl: this.baseUrl });
    this.log(`[control] listening on ${this.baseUrl} (data=${this.opts.dataDir})`);
    return this.actualPort;
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = null;
    this.store.event({ kind: 'control-stopped' });
  }

  listRegistered(): RegisteredNode[] {
    return [...this.store.registry.values()];
  }

  requireRelease(rid: string): ReleaseRecord {
    const rec = this.store.releases.get(rid);
    if (!rec) throw new ApiError(404, 'release-not-found', `发布不存在: ${rid}`);
    return rec;
  }

  // ------------------------------------------------------------- 发布提交

  async submitRelease(dto: SubmitReleaseDto): Promise<{ release: ReleaseRecord; assignments: AssignmentResult[] }> {
    if (!dto.pack || !dto.pack.version) throw new ApiError(400, 'bad-request', '缺少规则包或版本');
    if (!Array.isArray(dto.batches) || dto.batches.length === 0) throw new ApiError(400, 'bad-request', '必须指定至少一个批次');
    const orders = dto.batches.map((b) => b.order);
    if (new Set(orders).size !== orders.length) throw new ApiError(400, 'bad-batch', '批次 order 必须唯一');
    for (const b of dto.batches) {
      if (!Array.isArray(b.nodeIds) || b.nodeIds.length === 0) throw new ApiError(400, 'bad-batch', `批次 ${b.id} 没有目标节点`);
    }
    const releaseId = newId('rel');
    const segmentSize = dto.segmentSize && dto.segmentSize > 0 ? dto.segmentSize : 256 * 1024;
    const built = buildReleasePackage(releaseId, dto.pack, segmentSize);
    // 控制端留存整包字节，可作为本地发布源向节点补发（运维提交即落盘）
    writeFileAtomic(join(this.store.dataDir, 'packages', `${releaseId}.pack.bin`), built.packBytes);
    const rec: ReleaseRecord = {
      releaseId,
      version: dto.version || dto.pack.version,
      packSha256: built.manifest.packSha256,
      manifest: built.manifest,
      batches: dto.batches.map((b) => ({ ...b, nodeIds: [...b.nodeIds] })),
      createdAt: nowIso(),
      sourceUrl: dto.sourceUrl,
      reason: dto.reason,
      status: 'active',
      reported: {},
    };
    this.store.saveRelease(rec);
    this.store.event({
      kind: 'release-submitted',
      releaseId,
      version: rec.version,
      segments: built.manifest.segmentCount,
      packSha256: rec.packSha256.slice(0, 12),
      batches: rec.batches.map((b) => ({ id: b.id, order: b.order, nodes: b.nodeIds })),
    });
    this.log(`[control] 已提交发布 ${releaseId} v${rec.version}，${built.manifest.segmentCount} 段，批次 ${rec.batches.length} 个`);

    const assignments: AssignmentResult[] = [];
    for (const batch of rec.batches) {
      for (const nodeId of batch.nodeIds) {
        assignments.push(await this.assignNode(rec, nodeId));
      }
    }
    return { release: rec, assignments };
  }

  /** 把发布清单下发给单个节点（节点侧幂等） */
  async assignNode(rec: ReleaseRecord, nodeId: string): Promise<AssignmentResult> {
    const batch = rec.batches.find((b) => b.nodeIds.includes(nodeId));
    if (!batch) return { nodeId, ok: false, error: 'node-not-in-batches' };
    const reg = this.store.registry.get(nodeId);
    if (!reg) return { nodeId, ok: false, error: 'node-not-registered' };
    try {
      const resp = await this.client.postJson<{ ok: boolean; state?: NodeReleaseState }>(`${reg.baseUrl}/agent/releases/assign`, {
        releaseId: rec.releaseId,
        version: rec.version,
        manifest: rec.manifest,
        batch,
      });
      if (resp.status !== 200 || !resp.json?.ok) {
        return { nodeId, ok: false, error: `HTTP ${resp.status} ${resp.text.slice(0, 160)}` };
      }
      const state = resp.json.state;
      if (state) {
        rec.reported[nodeId] = state;
        this.store.saveRelease(rec);
      }
      this.store.event({ kind: 'assign-ok', releaseId: rec.releaseId, nodeId });
      return { nodeId, ok: true };
    } catch (err) {
      return { nodeId, ok: false, error: (err as Error).message };
    }
  }

  /** 节点注册/心跳后，补齐尚未收到的发布指派（重启/晚注册接续） */
  async ensureAssignmentsForNode(nodeId: string, snapshot?: { releases?: Record<string, NodeReleaseState> }): Promise<void> {
    for (const rec of this.store.releases.values()) {
      const inBatch = rec.batches.some((b) => b.nodeIds.includes(nodeId));
      if (!inBatch) continue;
      const known = snapshot?.releases?.[rec.releaseId] ?? rec.reported[nodeId];
      if (known && known.manifest?.releaseId === rec.releaseId) continue;
      await this.assignNode(rec, nodeId);
    }
  }

  // ------------------------------------------------------------- 节点注册/心跳

  async registerNode(body: RegisterNodeRequest): Promise<RegisteredNode> {
    if (!body?.nodeId || !body.baseUrl) throw new ApiError(400, 'bad-request', '注册需要 nodeId 与 baseUrl');
    const existing = this.store.registry.get(body.nodeId);
    const reg: RegisteredNode = {
      nodeId: body.nodeId,
      baseUrl: body.baseUrl,
      registeredAt: existing?.registeredAt ?? nowIso(),
      lastSeenAt: nowIso(),
    };
    this.store.registry.set(body.nodeId, reg);
    this.store.saveRegistry();
    this.store.event({ kind: 'node-registered', nodeId: body.nodeId, baseUrl: body.baseUrl });
    this.log(`[control] 节点注册 ${body.nodeId} @ ${body.baseUrl}`);
    void this.ensureAssignmentsForNode(body.nodeId);
    return reg;
  }

  async heartbeat(nodeId: string, body: HeartbeatRequest): Promise<void> {
    const reg = this.store.registry.get(nodeId);
    if (!reg) {
      // 节点可能在控制端重启后重新注册；心跳兜底注册
      await this.registerNode({ nodeId, baseUrl: body.baseUrl });
    } else {
      reg.baseUrl = body.baseUrl || reg.baseUrl;
      reg.lastSeenAt = nowIso();
      this.store.saveRegistry();
    }
    if (body.snapshot?.releases) {
      for (const [rid, state] of Object.entries(body.snapshot.releases)) {
        const rec = this.store.releases.get(rid);
        if (rec && rec.batches.some((b) => b.nodeIds.includes(nodeId))) {
          rec.reported[nodeId] = state;
          this.store.saveRelease(rec);
        }
      }
    }
    void this.ensureAssignmentsForNode(nodeId, body.snapshot);
  }

  // ------------------------------------------------------------- 决策

  async createDecision(rid: string, req: DecisionRequest): Promise<DecisionRecord[]> {
    const rec = this.requireRelease(rid);
    const type = req.type as DecisionType;
    if (!['pause', 'resume', 'rollback'].includes(type)) throw new ApiError(400, 'bad-decision', `未知决策类型 ${type}`);
    let targets: string[];
    let batchId: string | undefined = req.batchId;
    if (req.targetNodeId) {
      targets = [req.targetNodeId];
      const b = rec.batches.find((bb) => bb.nodeIds.includes(req.targetNodeId!));
      batchId = batchId ?? b?.id;
    } else if (req.batchId) {
      const b = rec.batches.find((bb) => bb.id === req.batchId);
      if (!b) throw new ApiError(404, 'batch-not-found', `批次不存在: ${req.batchId}`);
      targets = b.nodeIds;
    } else {
      targets = rec.batches.flatMap((b) => b.nodeIds);
    }
    const records: DecisionRecord[] = [];
    for (const targetNodeId of targets) {
      const seq = this.store.nextSeq(rid);
      const record: DecisionRecord = {
        seq,
        releaseId: rid,
        type,
        targetNodeId,
        batchId,
        reason: req.reason,
        createdAt: nowIso(),
        delivery: { [targetNodeId]: { status: 'pending' } },
      };
      this.store.appendDecision(record);
      records.push(record);
    }
    // 主动推送；离线节点保留 pending，由节点重连后拉取补做
    await Promise.allSettled(records.map((r) => this.dispatchDecision(r)));
    return records;
  }

  /** 把一条决策推给目标节点并依据确认结果更新投递状态（确认以节点回执为界） */
  async dispatchDecision(rec: DecisionRecord): Promise<boolean> {
    const nodeId = rec.targetNodeId;
    const reg = this.store.registry.get(nodeId);
    if (!reg) {
      rec.delivery[nodeId] = { status: 'pending', error: 'node-not-registered' };
      this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
      return false;
    }
    try {
      const resp = await this.client.request<{ ok?: boolean; applied?: boolean; restoredVersion?: string; phase?: string; error?: string }>(
        `${reg.baseUrl}/agent/decisions`,
        { method: 'POST', body: rec, timeoutMs: 8000 },
      );
      const body = resp.json;
      if (resp.status === 200 && body?.ok) {
        rec.delivery[nodeId] = {
          status: 'confirmed',
          confirmedAt: nowIso(),
          appliedSeq: rec.seq,
          restoredVersion: body.restoredVersion,
        };
        this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
        this.store.event({ kind: 'decision-confirmed', seq: rec.seq, type: rec.type, nodeId, restored: body.restoredVersion });
        return true;
      }
      rec.delivery[nodeId] = { status: 'pending', error: body?.error ?? `HTTP ${resp.status}` };
      this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
      return false;
    } catch (err) {
      rec.delivery[nodeId] = { status: 'pending', error: (err as Error).message };
      this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
      return false;
    }
  }

  ackDecision(rid: string, body: AckDecisionRequest): DecisionRecord {
    const list = this.store.decisions.get(rid) ?? [];
    const rec = list.find((d) => d.seq === body.seq && d.targetNodeId === body.nodeId);
    if (!rec) throw new ApiError(404, 'decision-not-found', `决策 #${body.seq} for ${body.nodeId} 不存在`);
    rec.delivery[body.nodeId] = {
      status: body.applied ? 'confirmed' : 'failed',
      confirmedAt: nowIso(),
      appliedSeq: body.seq,
      restoredVersion: body.restoredVersion,
      error: body.error,
    };
    this.store.saveDecisions(rid, list);
    return rec;
  }

  pendingDecisions(rid: string, nodeId: string, since: number): DecisionRecord[] {
    return (this.store.decisions.get(rid) ?? []).filter((d) => d.targetNodeId === nodeId && d.seq > since);
  }

  detail(rid: string): ControlReleaseDetail {
    const release = this.requireRelease(rid);
    const decisions = this.store.decisions.get(rid) ?? [];
    const registry: ControlReleaseDetail['registry'] = {};
    for (const [id, reg] of this.store.registry) registry[id] = reg;
    return { release, decisions, nodeStates: release.reported, registry };
  }

  /** 从控制端留存的整包中切出指定分段（控制端即本地发布源） */
  releaseSegmentBytes(rid: string, index: number): { bytes: Buffer; sha256: string; size: number } | null {
    const rec = this.store.releases.get(rid);
    if (!rec) return null;
    const meta = rec.manifest.segments.find((s) => s.index === index);
    if (!meta) return null;
    let pack: Buffer;
    try {
      pack = readFileSync(join(this.store.dataDir, 'packages', `${rid}.pack.bin`));
    } catch {
      return null;
    }
    let offset = 0;
    for (const seg of rec.manifest.segments) {
      if (seg.index === index) {
        return { bytes: Buffer.from(pack.subarray(offset, offset + seg.size)), sha256: seg.sha256, size: seg.size };
      }
      offset += seg.size;
    }
    return null;
  }

  /** 记录最近一轮接力调度结果，运维详情接口可直接看到“等待补齐” */
  recordRound(rid: string, report: RoundReport): void {
    const rec = this.store.releases.get(rid);
    if (!rec) return;
    rec.relayStatus = {
      round: report.round,
      at: report.finishedAt,
      transfers: report.executed.map((e) => ({ from: e.from, to: e.to, index: e.index, ok: e.ok, error: e.error })),
      unfulfillable: report.unfulfillable,
    };
    this.store.saveRelease(rec);
  }

  // ------------------------------------------------------------- 席位交接（旧目标 → 备用节点）

  private handoversOf(rec: ReleaseRecord): SeatHandover[] {
    rec.handovers ??= [];
    return rec.handovers;
  }

  findHandover(rid: string, handoverId?: string): SeatHandover | undefined {
    const rec = this.store.releases.get(rid);
    if (!rec) return undefined;
    const list = this.handoversOf(rec);
    if (handoverId) return list.find((h) => h.handoverId === handoverId);
    return [...list].reverse().find((h) => h.status !== 'completed') ?? list[list.length - 1];
  }

  /**
   * 运维在控制端发起席位替换：用“已注册的备用节点”替换本发布某批次中尚未启用的旧目标。
   * 严格沿用原 releaseId / batch（同 id、同 order、同槽位）/ manifest，只换席位成员。
   * 同 requestKey（或缺省派生键）的重试幂等：控制端重启后重试原申请不会产生第二个成员/交接单。
   */
  async replaceSeat(
    rid: string,
    dto: SeatReplaceRequest,
  ): Promise<{ handover: SeatHandover; replayed: boolean; assignment?: AssignmentResult }> {
    const rec = this.requireRelease(rid);
    const oldNodeId = dto?.oldNodeId;
    const standbyNodeId = dto?.standbyNodeId;
    if (!oldNodeId || !standbyNodeId) throw new ApiError(400, 'bad-request', '席位替换需要 oldNodeId 与 standbyNodeId');
    if (oldNodeId === standbyNodeId) throw new ApiError(400, 'bad-request', '备用节点不能与旧目标相同');
    const requestKey =
      dto.requestKey && dto.requestKey.trim()
        ? dto.requestKey.trim()
        : `hk-${sha256(`${rid}|${oldNodeId}|${standbyNodeId}`).slice(0, 16)}`;

    const list = this.handoversOf(rec);
    // 1) 幂等重试：同一申请键直接返回原交接单（重启/重试原申请的核心保证）
    const byKey = list.find((h) => h.requestKey === requestKey);
    if (byKey) {
      this.store.event({ kind: 'seat-replace-replay', releaseId: rid, handoverId: byKey.handoverId, requestKey });
      const assignment = await this.assignNode(rec, standbyNodeId).catch((err) => ({
        nodeId: standbyNodeId,
        ok: false,
        error: (err as Error).message,
      }));
      await this.redispatchSeatDecision(byKey).catch(() => {});
      return { handover: byKey, replayed: true, assignment };
    }
    // 同一旧席位已有交接单：只允许同一替补重试，否则拒绝（一个席位同一时间只有一个接替者）
    const byOld = list.find((h) => h.oldNodeId === oldNodeId);
    if (byOld) {
      if (byOld.standbyNodeId === standbyNodeId) {
        const assignment = await this.assignNode(rec, standbyNodeId).catch((err) => ({
          nodeId: standbyNodeId,
          ok: false,
          error: (err as Error).message,
        }));
        return { handover: byOld, replayed: true, assignment };
      }
      throw new ApiError(
        409,
        'seat-already-replaced',
        `旧节点 ${oldNodeId} 的席位已由 ${byOld.standbyNodeId} 接替（交接单 ${byOld.handoverId}），不能再替换为 ${standbyNodeId}`,
        { handoverId: byOld.handoverId, currentStandby: byOld.standbyNodeId },
      );
    }

    // 2) 旧目标必须仍在原批次席位上（首次申请）
    const batch = rec.batches.find((b) => b.nodeIds.includes(oldNodeId));
    if (!batch) {
      throw new ApiError(404, 'seat-not-found', `节点 ${oldNodeId} 不属于发布 ${rid} 的任何批次席位`);
    }
    const seatIndex = batch.nodeIds.indexOf(oldNodeId);

    // 3) 替补必须是控制端已注册节点，且尚未作为本发布任何批次的目标
    const standbyReg = this.store.registry.get(standbyNodeId);
    if (!standbyReg) {
      throw new ApiError(404, 'standby-not-registered', `备用节点 ${standbyNodeId} 尚未在控制端注册，请先注册后再替换`);
    }
    if (rec.batches.some((b) => b.nodeIds.includes(standbyNodeId))) {
      throw new ApiError(409, 'standby-already-target', `备用节点 ${standbyNodeId} 已经是本发布的批次目标，不能再作为替补`);
    }

    // 4) 只能替换“尚未启用”的目标：已实际生效目标版本的节点不允许替换
    const oldLive = await this.fetchNodeState(oldNodeId, rid);
    const oldState = oldLive ?? rec.reported[oldNodeId];
    if (oldState && (oldState.phase === 'enabled' || oldState.effectiveVersion === rec.version)) {
      throw new ApiError(
        409,
        'target-already-enabled',
        `旧目标 ${oldNodeId} 已启用 ${rec.version}（phase=${oldState.phase}），只能替换尚未启用的目标`,
        { phase: oldState.phase, effectiveVersion: oldState.effectiveVersion },
      );
    }

    // 5) 计算旧机独有的完好分段（申请时刻集群实况：旧机持有且无其他节点持有完好副本）
    const uniqueIndexes = await this.computeUniqueIndexes(rec, oldNodeId);

    const handover: SeatHandover = {
      handoverId: newId('ho'),
      requestKey,
      releaseId: rid,
      batchId: batch.id,
      batchOrder: batch.order,
      seatId: `${rid}/${batch.id}#${seatIndex}`,
      seatIndex,
      oldNodeId,
      standbyNodeId,
      reason: dto.reason,
      status: 'requested',
      uniqueIndexes,
      relayedIndexes: [],
      verifiedIndexes: [],
      oldDecommissioned: false,
      requestedAt: nowIso(),
      updatedAt: nowIso(),
      events: [
        {
          at: nowIso(),
          type: 'replace-requested',
          detail: { oldNodeId, standbyNodeId, batchId: batch.id, seatIndex, uniqueIndexes, reason: dto.reason },
        },
      ],
    };
    list.push(handover);

    // 6) 按原槽位置换席位成员：批次 id/order、发布、清单全部不变；席位上始终只有替补一个成员
    batch.nodeIds[seatIndex] = standbyNodeId;
    this.store.saveRelease(rec);
    this.store.event({
      kind: 'seat-replace-requested',
      releaseId: rid,
      handoverId: handover.handoverId,
      batchId: batch.id,
      seatId: handover.seatId,
      oldNodeId,
      standbyNodeId,
      uniqueIndexes,
    });
    this.log(
      `[control] 席位交接 ${handover.seatId}: ${oldNodeId} → 已注册备用 ${standbyNodeId}（沿用发布 ${rid} / 批次 ${batch.id} / 清单 ${rec.manifest.segmentCount} 段；旧机独有段 [${uniqueIndexes.join(',')}]）`,
    );

    // 7) 把同一份清单/批次指派给替补（节点侧幂等），并向旧机下发带单调 seq 的 seat-replace 决策
    const assignment = await this.assignNode(rec, standbyNodeId).catch((err) => ({
      nodeId: standbyNodeId,
      ok: false,
      error: (err as Error).message,
    }));
    await this.dispatchSeatReplacedDecision(rec, handover).catch((err) => {
      this.log(`[control] 席位替换决策投递 ${oldNodeId} 失败（将由重连拉取补做）: ${(err as Error).message}`);
    });
    this.store.saveRelease(rec);
    return { handover, replayed: false, assignment };
  }

  /** 申请时刻：旧机 have 中完好、且其他在途节点均无完好副本的分段下标 */
  private async computeUniqueIndexes(rec: ReleaseRecord, oldNodeId: string): Promise<number[]> {
    const batchNodeIds = rec.batches.flatMap((b) => b.nodeIds);
    const ids = Array.from(new Set([oldNodeId, ...batchNodeIds]));
    const states = await Promise.all(
      ids.map(async (id) => {
        const live = await this.fetchNodeState(id, rec.releaseId);
        return { id, st: live ?? rec.reported[id] ?? null };
      }),
    );
    const oldSt = states.find((s) => s.id === oldNodeId)?.st;
    if (!oldSt) return [];
    const corrupt = new Set(oldSt.corrupt);
    const oldGood = new Set(oldSt.have.filter((i) => !corrupt.has(i)));
    const otherHolders = new Map<number, number>();
    for (const s of states) {
      if (!s.st || s.id === oldNodeId) continue;
      const c = new Set(s.st.corrupt);
      for (const i of s.st.have) if (!c.has(i)) otherHolders.set(i, (otherHolders.get(i) ?? 0) + 1);
    }
    return rec.manifest.segments.map((m) => m.index).filter((i) => oldGood.has(i) && (otherHolders.get(i) ?? 0) === 0);
  }

  /** 构造并持久化（不推送）seat-replace 决策记录 */
  private buildSeatDecision(rec: ReleaseRecord, h: SeatHandover): DecisionRecord {
    const seq = this.store.nextSeq(rec.releaseId);
    const record: DecisionRecord = {
      seq,
      releaseId: rec.releaseId,
      type: 'seat-replace',
      targetNodeId: h.oldNodeId,
      batchId: h.batchId,
      reason: h.reason ?? `席位交接：由备用节点 ${h.standbyNodeId} 接替`,
      createdAt: nowIso(),
      delivery: { [h.oldNodeId]: { status: 'pending' } },
      seat: {
        handoverId: h.handoverId,
        seatId: h.seatId,
        oldNodeId: h.oldNodeId,
        standbyNodeId: h.standbyNodeId,
        batchId: h.batchId,
      },
    };
    this.store.appendDecision(record);
    h.decisionSeq = seq;
    return record;
  }

  private async dispatchSeatReplacedDecision(rec: ReleaseRecord, h: SeatHandover): Promise<void> {
    const list = this.store.decisions.get(rec.releaseId) ?? [];
    let decision = list.find((d) => d.type === 'seat-replace' && d.seat?.handoverId === h.handoverId);
    if (!decision) decision = this.buildSeatDecision(rec, h);
    await this.dispatchDecision(decision);
  }

  /** 重试路径：把原 seat-replace 决策再投一次（节点按 seq 幂等，不会重复切版） */
  private async redispatchSeatDecision(h: SeatHandover): Promise<void> {
    const list = this.store.decisions.get(h.releaseId) ?? [];
    const decision = list.find((d) => d.type === 'seat-replace' && d.seat?.handoverId === h.handoverId);
    if (decision) await this.dispatchDecision(decision);
  }

  /** 记录某段已由旧机接力到替补（脚本/调度器每段成功后可调用） */
  markHandoverRelayed(rid: string, handoverId: string, index: number): SeatHandover {
    const rec = this.requireRelease(rid);
    const h = this.findHandover(rid, handoverId);
    if (!h) throw new ApiError(404, 'handover-not-found', `交接单不存在: ${handoverId}`);
    if (!h.relayedIndexes.includes(index)) h.relayedIndexes = [...h.relayedIndexes, index].sort((a, b) => a - b);
    if (h.status === 'requested') h.status = 'relaying';
    h.events.push({ at: nowIso(), type: 'segment-relayed', detail: { index } });
    h.updatedAt = nowIso();
    this.store.saveRelease(rec);
    return h;
  }

  /**
   * 交接验真闸门：控制端直接从替补磁盘回拉旧机独有分段字节，
   * 按清单核对长度与 sha256（替补接收时已做一次验真落盘，这里是下线确认前的独立复核）。
   * 全部独有段复核通过后交接单进入 verified。
   */
  async refreshHandoverVerification(rid: string, handoverId?: string): Promise<SeatHandover> {
    const rec = this.requireRelease(rid);
    const h = this.findHandover(rid, handoverId);
    if (!h) throw new ApiError(404, 'handover-not-found', '没有可核验的席位交接单');
    const reg = this.store.registry.get(h.standbyNodeId);
    if (!reg) throw new ApiError(409, 'standby-not-registered', `替补 ${h.standbyNodeId} 未注册，无法验真`);

    const verified: number[] = [];
    for (const index of h.uniqueIndexes) {
      const meta = rec.manifest.segments.find((s) => s.index === index);
      if (!meta) continue;
      try {
        const got = await this.client.getBuffer(`${reg.baseUrl}/agent/segments/${encodeURIComponent(rid)}/${index}`);
        if (got.status === 200 && got.bytes.length === meta.size && sha256(got.bytes) === meta.sha256) {
          verified.push(index);
        }
      } catch {
        // 替补暂时不可达/段尚未落盘：本轮不计入验真，下轮继续
      }
    }
    const prev = new Set(h.verifiedIndexes);
    h.verifiedIndexes = verified.sort((a, b) => a - b);
    for (const i of h.verifiedIndexes) {
      if (!prev.has(i)) h.events.push({ at: nowIso(), type: 'segment-verified', detail: { index: i } });
    }
    const allDone = h.uniqueIndexes.length === 0 || h.verifiedIndexes.length === h.uniqueIndexes.length;
    if (allDone && h.status !== 'completed') {
      if (h.status !== 'verified') {
        h.status = 'verified';
        h.verifiedAt = nowIso();
        h.events.push({ at: nowIso(), type: 'handover-verified', detail: { uniqueIndexes: h.uniqueIndexes } });
        this.store.event({ kind: 'seat-handover-verified', releaseId: rid, handoverId: h.handoverId, standby: h.standbyNodeId });
        this.log(`[control] 席位交接 ${h.seatId}：旧机独有段 [${h.uniqueIndexes.join(',')}] 已在替补 ${h.standbyNodeId} 验真落盘`);
      }
    } else if (h.verifiedIndexes.length > 0 && h.status === 'requested') {
      h.status = 'relaying';
    }
    h.updatedAt = nowIso();
    this.store.saveRelease(rec);
    return h;
  }

  /**
   * 确认旧机可下线：必须先通过 refreshHandoverVerification 的全部独有段验真。
   * 确认后交接完成；旧机此后（即使进程仍在或收到迟到启用指令）也不能再切版。
   */
  async confirmSeatRetire(rid: string, handoverId?: string): Promise<SeatHandover> {
    const rec = this.requireRelease(rid);
    const h = await this.refreshHandoverVerification(rid, handoverId);
    const missing = h.uniqueIndexes.filter((i) => !h.verifiedIndexes.includes(i));
    if (missing.length > 0) {
      throw new ApiError(
        409,
        'handover-not-verified',
        `旧机 ${h.oldNodeId} 的独有分段 [${missing.join(',')}] 尚未在替补 ${h.standbyNodeId} 验真落盘，不能确认旧机下线`,
        { handoverId: h.handoverId, uniqueIndexes: h.uniqueIndexes, verifiedIndexes: h.verifiedIndexes, missing },
      );
    }
    if (h.status === 'completed') return h; // 重复确认幂等
    h.status = 'completed';
    h.oldDecommissioned = true;
    h.completedAt = nowIso();
    h.updatedAt = nowIso();
    h.events.push({ at: nowIso(), type: 'retire-confirmed', detail: { oldNodeId: h.oldNodeId, standbyNodeId: h.standbyNodeId } });
    this.store.saveRelease(rec);
    this.store.event({
      kind: 'seat-retire-confirmed',
      releaseId: rid,
      handoverId: h.handoverId,
      seatId: h.seatId,
      oldNodeId: h.oldNodeId,
      standbyNodeId: h.standbyNodeId,
    });
    this.log(`[control] 席位交接完成：旧机 ${h.oldNodeId} 已确认可下线，席位 ${h.seatId} 唯一成员为替补 ${h.standbyNodeId}`);
    return h;
  }

  /** 节点是否因席位交接而被禁止切版（供启用闸门与路由复用） */
  private seatEnableBlock(rec: ReleaseRecord, nodeId: string): ApiError | null {
    const replaced = this.handoversOf(rec).find((h) => h.oldNodeId === nodeId);
    if (replaced) {
      return new ApiError(
        409,
        'seat-replaced',
        `节点 ${nodeId} 已在席位交接中被备用节点 ${replaced.standbyNodeId} 替换${replaced.status === 'completed' ? '并确认下线' : '（交接进行中）'}，迟到的启用指令不能让旧机切版`,
        { handoverId: replaced.handoverId, standbyNodeId: replaced.standbyNodeId, handoverStatus: replaced.status },
      );
    }
    const locking = this.handoversOf(rec).find((h) => h.standbyNodeId === nodeId && h.status !== 'completed');
    if (locking) {
      return new ApiError(
        409,
        'seat-handover',
        `席位 ${locking.seatId} 正在交接（状态 ${locking.status}），交接完成前该席位不能切版；其他节点不受影响`,
        { handoverId: locking.handoverId, oldNodeId: locking.oldNodeId, handoverStatus: locking.status },
      );
    }
    return null;
  }

  // ------------------------------------------------------------- 逐台启用 + 批次闸门

  async fetchNodeState(nodeId: string, rid: string): Promise<NodeReleaseState | null> {
    const reg = this.store.registry.get(nodeId);
    if (!reg) return null;
    try {
      const resp = await this.client.request<{ state: NodeReleaseState }>(`${reg.baseUrl}/agent/releases/${encodeURIComponent(rid)}/state`, {
        method: 'GET',
        timeoutMs: 5000,
      });
      return resp.json?.state ?? null;
    } catch {
      return null;
    }
  }

  /** 运维逐台启用；前一批全部实际生效后才允许切换当前批任何节点 */
  async enableNode(rid: string, nodeId: string): Promise<{ nodeId: string; effectiveVersion: string; batchId: string; phase: string }> {
    const rec = this.requireRelease(rid);

    // 席位交接硬约束：旧机（无论是否还在批次名册）的迟到启用一律拒绝；
    // 交接未完成时替补所在席位锁定，不能切版。
    const seatBlock = this.seatEnableBlock(rec, nodeId);
    if (seatBlock) throw seatBlock;

    const batch = rec.batches.find((b) => b.nodeIds.includes(nodeId));
    if (!batch) throw new ApiError(404, 'node-not-in-release', `节点 ${nodeId} 不属于发布 ${rid}`);

    // 批次闸门：所有 order 更小的批次，其每个节点都必须实际运行目标版本
    const prevBatches = rec.batches.filter((b) => b.order < batch.order).sort((a, b) => a.order - b.order);
    for (const pb of prevBatches) {
      for (const prevNode of pb.nodeIds) {
        const live = await this.fetchNodeState(prevNode, rid);
        const st = live ?? rec.reported[prevNode];
        if (!st || st.phase !== 'enabled' || st.effectiveVersion !== rec.version) {
          throw new ApiError(409, 'batch-gate', `前一批 ${pb.id} 的节点 ${prevNode} 尚未全部实际生效（当前 ${st?.effectiveVersion ?? '未知'}），不能切换批次 ${batch.id}`, {
            previousBatch: pb.id,
            previousNode: prevNode,
            actualVersion: st?.effectiveVersion ?? null,
            requiredVersion: rec.version,
          });
        }
      }
    }

    const target = await this.fetchNodeState(nodeId, rid);
    if (!target) throw new ApiError(503, 'node-unreachable', `节点 ${nodeId} 不可达，无法启用`);
    if (!target.ready) {
      throw new ApiError(409, 'not-ready', `节点 ${nodeId} 尚未收齐校验（${target.have.length}/${target.manifest.segmentCount}）`, {
        have: target.have,
        total: target.manifest.segmentCount,
        unfulfillable: target.corrupt,
      });
    }
    if (target.paused) throw new ApiError(409, 'paused', `节点 ${nodeId} 的暂停决定已确认，需先恢复才能切换`);

    const reg = this.store.registry.get(nodeId)!;
    const resp = await this.client.postJson<{ ok?: boolean; effectiveVersion: string; phase: string; error?: string; code?: string }>(
      `${reg.baseUrl}/agent/releases/${encodeURIComponent(rid)}/enable`,
      {},
    );
    if (resp.status !== 200 || !resp.json?.ok) {
      const body = resp.json;
      throw new ApiError(resp.status === 409 ? 409 : 502, body?.code ?? 'enable-failed', body?.error ?? `节点启用失败 HTTP ${resp.status}`);
    }
    const fresh = await this.fetchNodeState(nodeId, rid);
    if (fresh) rec.reported[nodeId] = fresh;
    this.store.saveRelease(rec);
    this.store.event({ kind: 'node-enabled', releaseId: rid, nodeId, batchId: batch.id, version: rec.version });
    this.log(`[control] 节点 ${nodeId}（批次 ${batch.id}）已逐台启用 → ${rec.version}`);
    const body = resp.json as { effectiveVersion: string; phase: string };
    return { nodeId, effectiveVersion: body.effectiveVersion, batchId: batch.id, phase: body.phase };
  }

  // ------------------------------------------------------------- HTTP 路由

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && p === '/health') {
      sendJson(res, 200, { ok: true, role: 'control', baseUrl: this.baseUrl, releases: this.store.releases.size, nodes: this.store.registry.size });
      return;
    }

    if (method === 'POST' && p === '/api/nodes/register') {
      const body = (await this.readJson(req)) as RegisterNodeRequest;
      const reg = await this.registerNode(body);
      sendJson(res, 200, { ok: true, node: reg });
      return;
    }

    let m: RegExpMatchArray | null;
    if (method === 'POST' && (m = p.match(/^\/api\/nodes\/([^/]+)\/heartbeat$/))) {
      const body = (await this.readJson(req)) as HeartbeatRequest;
      await this.heartbeat(decodeURIComponent(m[1]), body);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && p === '/api/nodes') {
      sendJson(res, 200, { ok: true, nodes: this.listRegistered() });
      return;
    }

    if (method === 'POST' && p === '/api/releases') {
      const dto = (await this.readJson(req)) as SubmitReleaseDto;
      const result = await this.submitRelease(dto);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'GET' && p === '/api/releases') {
      sendJson(res, 200, { ok: true, releases: [...this.store.releases.values()].map((r) => ({ releaseId: r.releaseId, version: r.version, createdAt: r.createdAt, batches: r.batches, status: r.status, segments: r.manifest.segmentCount })) });
      return;
    }

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/enable$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as EnableNodeRequest;
      const result = await this.enableNode(rid, body.nodeId);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/seat-replace$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as SeatReplaceRequest;
      const result = await this.replaceSeat(rid, body);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/seat-retire$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as SeatRetireRequest;
      const handover = await this.confirmSeatRetire(rid, body?.handoverId);
      sendJson(res, 200, { ok: true, handover });
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)\/handovers$/))) {
      const rid = decodeURIComponent(m[1]);
      const rec = this.requireRelease(rid);
      sendJson(res, 200, { ok: true, handovers: this.handoversOf(rec) });
      return;
    }

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/decisions\/ack$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as AckDecisionRequest;
      const rec = this.ackDecision(rid, body);
      sendJson(res, 200, { ok: true, seq: rec.seq });
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)\/decisions\/pending$/))) {
      const rid = decodeURIComponent(m[1]);
      const nodeId = url.searchParams.get('nodeId') ?? '';
      const since = Number(url.searchParams.get('since') ?? '0');
      sendJson(res, 200, { ok: true, decisions: this.pendingDecisions(rid, nodeId, Number.isFinite(since) ? since : 0) });
      return;
    }

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/decisions$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as DecisionRequest;
      const records = await this.createDecision(rid, body);
      sendJson(res, 200, { ok: true, decisions: records });
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)\/decisions$/))) {
      const rid = decodeURIComponent(m[1]);
      this.requireRelease(rid);
      sendJson(res, 200, { ok: true, decisions: this.store.decisions.get(rid) ?? [] });
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)\/source\/manifest$/))) {
      const rid = decodeURIComponent(m[1]);
      const rec = this.requireRelease(rid);
      sendJson(res, 200, { ok: true, manifest: rec.manifest });
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)\/source\/segments\/(\d+)$/))) {
      const rid = decodeURIComponent(m[1]);
      const index = Number(m[2]);
      const seg = this.releaseSegmentBytes(rid, index);
      if (!seg) return sendError(res, 404, `控制端没有发布 ${rid} 的分段 ${index}`);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-release-id': rid,
        'x-segment-index': String(index),
        'x-segment-sha256': seg.sha256,
        'x-segment-size': String(seg.size),
      });
      res.end(seg.bytes);
      return;
    }

    if (method === 'GET' && (m = p.match(/^\/api\/releases\/([^/]+)$/))) {
      const rid = decodeURIComponent(m[1]);
      sendJson(res, 200, { ok: true, detail: this.detail(rid) });
      return;
    }

    sendError(res, 404, `未知控制端路由: ${method} ${p}`);
  }

  private async readJson(req: http.IncomingMessage): Promise<unknown> {
    const buf = await readRawBody(req);
    if (buf.length === 0) return {};
    return JSON.parse(buf.toString('utf8'));
  }
}
