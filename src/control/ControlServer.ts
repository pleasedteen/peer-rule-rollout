import http from 'node:http';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ControlStore } from './ControlStore';
import { buildReleasePackage } from '../node/NodeStore';
import { HttpClient, readRawBody, sendJson, sendError, listenServer, closeServer } from '../shared/http';
import { writeFileAtomic } from '../shared/persistence';
import { newId, nowIso } from '../shared/util';
import type {
  AppliedDecisionOutcome,
  DecisionDelivery,
  DecisionRecord,
  DecisionType,
  NodeReleaseState,
  RegisteredNode,
  ReleaseRecord,
  RoundReport,
} from '../shared/types';
import type {
  AckDecisionRequest,
  ApplyDecisionResponse,
  ControlReleaseDetail,
  DecisionRequest,
  EnableNodeRequest,
  HeartbeatRequest,
  RegisterNodeRequest,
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
          sendError(res, e.status ?? 500, e.message, e.extra);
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
          // 节点实际执行过但控制端仍 pending 的决定 → 按真实结果补回执
          this.recoverDeliveryFromSnapshot(rid, nodeId, state);
        }
      }
    }
    void this.ensureAssignmentsForNode(nodeId, body.snapshot);
  }

  // ------------------------------------------------------------- 决策

  async createDecision(rid: string, req: DecisionRequest): Promise<DecisionRecord[]> {
    const records = this.recordDecision(rid, req);
    // 主动推送；离线/乱序/缺前序的节点保留 pending，由节点重连后拉取按序补做
    await this.dispatchRecorded(records);
    return records;
  }

  /** 只记录决策（分配下发序号并落盘），不推送。供按任意顺序测试投递/乱序复现。 */
  recordDecision(rid: string, req: DecisionRequest): DecisionRecord[] {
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
      const targetSeq = this.store.nextTargetSeq(rid, targetNodeId);
      const record: DecisionRecord = {
        seq,
        targetSeq,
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
    return records;
  }

  /** 按记录顺序推送（正常在线路径在本次操作内返回确认） */
  async dispatchRecorded(records: DecisionRecord[]): Promise<void> {
    await Promise.allSettled(records.map((r) => this.dispatchDecision(r)));
  }

  /** 把一条决策推给目标节点，并按节点真实执行结果更新投递状态（确认以实际执行为界） */
  async dispatchDecision(rec: DecisionRecord): Promise<boolean> {
    const nodeId = rec.targetNodeId;
    const reg = this.store.registry.get(nodeId);
    if (!reg) {
      this.markPending(rec, nodeId, 'node-not-registered');
      return false;
    }
    try {
      const resp = await this.client.request<ApplyDecisionResponse & { error?: string }>(
        `${reg.baseUrl}/agent/decisions`,
        { method: 'POST', body: rec, timeoutMs: 8000 },
      );
      const body = resp.json;
      if (resp.status === 200 && body?.ok) {
        const result = this.reconcileApplied(rec.releaseId, body);
        this.store.event({
          kind: result ? 'decision-confirmed' : 'decision-staged',
          seq: rec.seq,
          type: rec.type,
          nodeId,
          restored: result?.restoredVersion,
        });
        return !!result;
      }
      this.markPending(rec, nodeId, body?.error ?? `HTTP ${resp.status}`);
      return false;
    } catch (err) {
      this.markPending(rec, nodeId, (err as Error).message);
      return false;
    }
  }

  /**
   * 依据节点回执落地投递状态。只增不减、不倒退：
   *  - outcome 存在 → 记为 confirmed，并写入节点实际执行结果（phase/restoredVersion）；
   *  - 无 outcome（乱序暂存）→ 保持 pending，绝不把已 confirmed 退回 pending；
   *  - 若该决定先前已 confirmed，保留原执行结果，迟到回执不覆盖。
   * 返回请求决定最终对应的投递记录（confirmed 时非空）。
   */
  private reconcileApplied(rid: string, body: ApplyDecisionResponse): DecisionDelivery | null {
    const list = this.store.decisions.get(rid) ?? [];
    let changed = false;
    const apply = (outcome: AppliedDecisionOutcome): DecisionDelivery | null => {
      const rec = list.find((d) => d.seq === outcome.seq);
      if (!rec) return null;
      const nodeId = rec.targetNodeId;
      const prev = rec.delivery[nodeId] ?? { status: 'pending' };
      if (prev.status === 'confirmed') return prev; // 已确认：保留首次执行结果
      const next: DecisionDelivery = {
        status: 'confirmed',
        confirmedAt: nowIso(),
        appliedAt: outcome.appliedAt,
        appliedSeq: outcome.seq,
        phase: outcome.phase,
        restoredVersion: outcome.restoredVersion,
      };
      rec.delivery[nodeId] = next;
      changed = true;
      return next;
    };
    let result: DecisionDelivery | null = null;
    if (body.outcome) result = apply(body.outcome);
    for (const outcome of body.flushed ?? []) {
      const r = apply(outcome);
      if (body.outcome && outcome.seq === body.outcome.seq) result = r;
    }
    if (changed) this.store.saveDecisions(rid, list);
    return result;
  }

  private markPending(rec: DecisionRecord, nodeId: string, error: string): void {
    const prev = rec.delivery[nodeId];
    if (prev?.status === 'confirmed' || prev?.status === 'failed') {
      // 已确认的决定不得退回待确认：迟到失败/超时只记录错误，不改状态
      if (prev.error !== error) {
        rec.delivery[nodeId] = { ...prev, error };
        this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
      }
      return;
    }
    rec.delivery[nodeId] = { status: 'pending', error };
    this.store.saveDecisions(rec.releaseId, this.store.decisions.get(rec.releaseId) ?? []);
  }

  ackDecision(rid: string, body: AckDecisionRequest): DecisionRecord {
    const list = this.store.decisions.get(rid) ?? [];
    const rec = list.find((d) => d.seq === body.seq && d.targetNodeId === body.nodeId);
    if (!rec) throw new ApiError(404, 'decision-not-found', `决策 #${body.seq} for ${body.nodeId} 不存在`);
    const prev = rec.delivery[body.nodeId] ?? { status: 'pending' as const };
    if (body.applied) {
      // 回执只确认真实执行结果；已确认的保留首次结果，迟到回执不覆盖
      if (prev.status !== 'confirmed') {
        rec.delivery[body.nodeId] = {
          status: 'confirmed',
          confirmedAt: nowIso(),
          appliedAt: body.appliedAt,
          appliedSeq: body.seq,
          phase: body.phase,
          restoredVersion: body.restoredVersion,
        };
        this.store.saveDecisions(rid, list);
      }
    } else if (prev.status !== 'confirmed' && prev.status !== 'failed' && prev.error !== body.error) {
      // applied=false（乱序暂存/未执行）：保持待确认，绝不让已确认倒退
      rec.delivery[body.nodeId] = { status: 'pending', error: body.error };
      this.store.saveDecisions(rid, list);
    }
    return rec;
  }

  /**
   * 该节点还没被确认执行的决定（按 targetSeq 升序）。
   * 已确认的无需重推，避免重复送达改变节点状态；未执行的保持待确认。
   */
  pendingDecisions(rid: string, nodeId: string, since: number): DecisionRecord[] {
    return (this.store.decisions.get(rid) ?? [])
      .filter((d) => d.targetNodeId === nodeId && (d.targetSeq ?? d.seq) > since)
      .filter((d) => (d.delivery[nodeId]?.status ?? 'pending') !== 'confirmed')
      .sort((a, b) => (a.targetSeq ?? a.seq) - (b.targetSeq ?? b.seq));
  }

  /**
   * 节点重连/重启后的回执补齐：把它实际执行过、但控制端仍为 pending 的决定
   * 按真实结果回填（包括回退当时恢复的版本）。重复送达保持原结果。
   */
  recoverDeliveryFromSnapshot(rid: string, nodeId: string, snapshot?: NodeReleaseState): void {
    if (!snapshot) return;
    const log = snapshot.decisionLog ?? {};
    const stage = snapshot.stagedDecisions ?? {};
    if (Object.keys(log).length === 0 && Object.keys(stage).length === 0) return;
    const list = this.store.decisions.get(rid) ?? [];
    let changed = false;
    for (const rec of list) {
      if (rec.targetNodeId !== nodeId) continue;
      if (rec.delivery[nodeId]?.status === 'confirmed') continue;
      const outcome = log[String(rec.seq)];
      if (outcome) {
        rec.delivery[nodeId] = {
          status: 'confirmed',
          confirmedAt: nowIso(),
          appliedAt: outcome.appliedAt,
          appliedSeq: rec.seq,
          phase: outcome.phase,
          restoredVersion: outcome.restoredVersion,
        };
        changed = true;
      } else if (!stage[String(rec.seq)] && rec.delivery[nodeId]?.status === 'failed') {
        // 节点既无执行记录、也未暂存，保持 pending 待重试
        rec.delivery[nodeId] = { status: 'pending' };
        changed = true;
      }
    }
    if (changed) this.store.saveDecisions(rid, list);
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

    if (method === 'POST' && (m = p.match(/^\/api\/releases\/([^/]+)\/decisions\/ack$/))) {
      const rid = decodeURIComponent(m[1]);
      const body = (await this.readJson(req)) as AckDecisionRequest;
      const rec = this.ackDecision(rid, body);
      sendJson(res, 200, { ok: true, seq: rec.seq, delivery: rec.delivery[body.nodeId] });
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
