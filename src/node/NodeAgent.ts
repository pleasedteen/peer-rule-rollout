import http from 'node:http';
import { join } from 'node:path';
import { NodeStore, assemblePackage, parsePack } from './NodeStore';
import { BASELINE_PACK, validateWithPack } from '../domain/rules';
import { HttpClient, readRawBody, sendJson, sendError, listenServer, closeServer } from '../shared/http';
import { sha256, nowIso, sleep } from '../shared/util';
import type {
  AppliedDecisionOutcome,
  DecisionRecord,
  ExecutedTransfer,
  Manifest,
  NodePhase,
  NodeReleaseState,
  NodeSnapshot,
  PlannedTransfer,
  RulePack,
  ValidateInput,
} from '../shared/types';
import type {
  AckDecisionRequest,
  ApplyDecisionResponse,
  AssignReleaseDto,
  FetchSourceRequest,
  RelaySendRequest,
  ValidateRequest,
} from '../shared/protocol';

/** 每节点一把状态变更锁：多个对端同时推不同分段时，state.json 不丢更新 */
class Mutex {
  private chain: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface NodeAgentOptions {
  nodeId: string;
  dataDir: string;
  controlUrl: string;
  port?: number;
  host?: string;
  baselinePack?: RulePack;
  /** 等速链路：每发一段附加的固定传输耗时（毫秒），用于本地等速验收 */
  transferDelayMs?: number;
  heartbeatIntervalMs?: number;
  /** 启动时是否自动注册/心跳（测试可关闭后手动驱动） */
  autoHeartbeat?: boolean;
  log?: (line: string) => void;
}

export interface RelaySendOutcome extends ExecutedTransfer {
  receiverStatus?: number;
}

export class NodeAgent {
  readonly store: NodeStore;
  private server: http.Server | null = null;
  private client = new HttpClient(20_000);
  private stateMutex = new Mutex();
  private outboundMutex = new Mutex();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private registerTimer: NodeJS.Timeout | null = null;
  baseUrl = '';
  actualPort = 0;
  readonly transferDelayMs: number;
  readonly heartbeatIntervalMs: number;
  readonly autoHeartbeat: boolean;
  lastHeartbeatError: string | null = null;
  outboundActive = false;
  private readonly log: (line: string) => void;
  private readonly baselinePack: RulePack;

  constructor(private readonly opts: NodeAgentOptions) {
    this.baselinePack = opts.baselinePack ?? BASELINE_PACK;
    this.store = new NodeStore(opts.dataDir, opts.nodeId, opts.controlUrl);
    this.transferDelayMs = opts.transferDelayMs ?? 0;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 1000;
    this.autoHeartbeat = opts.autoHeartbeat ?? true;
    this.log = opts.log ?? (() => {});
  }

  get nodeId(): string {
    return this.opts.nodeId;
  }

  get controlUrl(): string {
    return this.opts.controlUrl;
  }

  /** 启动：恢复本地状态 → 建 HTTP 入口 → 注册控制端 → 同步决策 */
  async start(): Promise<number> {
    // 首次启动：写入发布前基线规则快照并设为当前生效版本（回退的本地锚点）
    if (!this.store.state.activeVersion) {
      const bytes = Buffer.from(JSON.stringify(this.baselinePack), 'utf8');
      this.store.writePackBytes(this.baselinePack.version, bytes);
      this.store.state.activeVersion = this.baselinePack.version;
      this.store.state.activePackSha256 = sha256(bytes);
      this.store.persist();
      this.store.event({ kind: 'bootstrap', activeVersion: this.baselinePack.version });
    }

    // 重启巡检：核对所有在途发布的分段，恢复 have/corrupt/ready
    for (const state of Object.values(this.store.state.releases)) {
      this.reconcileFromDisk(state);
    }
    this.store.persist();

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        this.log(`[${this.nodeId}] handler error: ${(err as Error).message}`);
        if (!res.headersSent) sendError(res, 500, (err as Error).message);
        else res.end();
      });
    });
    this.actualPort = await listenServer(this.server, this.opts.port ?? 0, this.opts.host ?? '127.0.0.1');
    this.baseUrl = `http://127.0.0.1:${this.actualPort}`;

    if (this.autoHeartbeat) {
      void this.registerWithRetry();
      this.heartbeatTimer = setInterval(() => {
        void this.heartbeatOnce();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }
    this.store.event({ kind: 'started', baseUrl: this.baseUrl });
    this.log(`[${this.nodeId}] agent listening on ${this.baseUrl} (data=${this.opts.dataDir})`);
    return this.actualPort;
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.registerTimer) clearInterval(this.registerTimer);
    this.heartbeatTimer = null;
    this.registerTimer = null;
    if (this.server) await closeServer(this.server);
    this.server = null;
    this.store.event({ kind: 'stopped' });
  }

  // ---------------------------------------------------------------- 状态查询

  snapshot(): NodeSnapshot {
    return {
      nodeId: this.nodeId,
      activeVersion: this.store.state.activeVersion,
      activePackSha256: this.store.state.activePackSha256,
      releases: structuredCloneSafe(this.store.state.releases),
    };
  }

  getRelease(rid: string): NodeReleaseState | undefined {
    return this.store.state.releases[rid];
  }

  activePack(): RulePack {
    const bytes = this.store.readPackBytes(this.store.state.activeVersion);
    return parsePack(bytes);
  }

  // ---------------------------------------------------------------- 发布指派

  /** 控制端下发发布清单与批次归属 */
  async assignRelease(dto: AssignReleaseDto): Promise<NodeReleaseState> {
    return await this.stateMutex.run(async () => {
      const existing = this.store.state.releases[dto.releaseId];
      if (existing) {
        // 重复指派：只更新清单/批次等不可变信息，保留收包与决策进度
        existing.manifest = dto.manifest;
        existing.batchId = dto.batch.id;
        existing.batchOrder = dto.batch.order;
        this.reconcileFromDisk(existing);
        existing.updatedAt = nowIso();
        this.store.persist();
        return existing;
      }
      const state: NodeReleaseState = {
        releaseId: dto.releaseId,
        nodeId: this.nodeId,
        batchId: dto.batch.id,
        batchOrder: dto.batch.order,
        manifest: dto.manifest,
        have: [],
        corrupt: [],
        ready: false,
        effectiveVersion: this.store.state.activeVersion,
        preReleaseVersion: this.store.state.activeVersion,
        targetVersion: dto.manifest.version,
        paused: false,
        phase: 'collecting',
        lastDecisionSeq: 0,
        updatedAt: nowIso(),
      };
      this.store.state.releases[dto.releaseId] = state;
      this.reconcileFromDisk(state);
      state.updatedAt = nowIso();
      this.store.persist();
      this.store.event({
        kind: 'release-assigned',
        releaseId: dto.releaseId,
        batchId: dto.batch.id,
        batchOrder: dto.batch.order,
        preReleaseVersion: state.preReleaseVersion,
        segmentCount: dto.manifest.segmentCount,
      });
      this.log(`[${this.nodeId}] 接收发布 ${dto.releaseId} → 批次 ${dto.batch.id}，基线版本 ${state.preReleaseVersion}`);
      return state;
    });
  }

  /** 扫描分段目录核对哈希，恢复 have/corrupt；若已齐则尝试组装 */
  private reconcileFromDisk(state: NodeReleaseState): void {
    const { good, corrupt } = this.store.verifySegments(state.manifest);
    state.have = good.sort((a, b) => a - b);
    state.corrupt = corrupt.sort((a, b) => a - b);
    if (state.have.length === state.manifest.segmentCount && state.corrupt.length === 0) {
      try {
        this.assembleAndSnapshot(state);
        state.ready = true;
        if (state.phase === 'collecting') state.phase = state.paused ? 'paused' : 'ready';
      } catch (err) {
        state.ready = false;
        state.lastError = `组装失败: ${(err as Error).message}`;
      }
    } else {
      // 有缺失或损坏：即使此前 ready，也必须回到未齐状态，等待只补缺失/损坏段
      state.ready = false;
      if (state.phase !== 'enabled' && state.phase !== 'rolled-back') {
        state.phase = state.paused ? 'paused' : 'collecting';
      }
    }
  }

  private assembleAndSnapshot(state: NodeReleaseState): RulePack {
    const buffers = new Map<number, Buffer>();
    for (const meta of state.manifest.segments) {
      const buf = this.store.readSegmentBytes(state.releaseId, meta.index);
      if (!buf) throw new Error(`分段 ${meta.index} 落盘缺失`);
      buffers.set(meta.index, buf);
    }
    const packBytes = assemblePackage(state.manifest, buffers);
    const pack = parsePack(packBytes, state.targetVersion);
    this.store.writePackBytes(pack.version, packBytes);
    return pack;
  }

  // ---------------------------------------------------------------- 分段接收

  /** 接收同伴/源端推送的一段：校验哈希 → 原子落盘 → 齐包则组装快照 */
  async ingestSegment(
    rid: string,
    index: number,
    bytes: Buffer,
    expectedSha?: string,
    from = 'peer',
  ): Promise<{ duplicate: boolean; ready: boolean; phase: NodeReleaseState['phase']; have: number[] }> {
    return await this.stateMutex.run(async () => {
      const state = this.store.state.releases[rid];
      if (!state) throw new Error(`节点 ${this.nodeId} 尚未收到发布 ${rid} 的清单`);
      const meta = state.manifest.segments.find((s) => s.index === index);
      if (!meta) throw new Error(`分段下标 ${index} 不在清单中`);
      if (bytes.length !== meta.size || sha256(bytes) !== meta.sha256) {
        this.store.event({ kind: 'segment-reject', releaseId: rid, index, reason: 'hash-mismatch', from });
        throw new Error(`分段 ${index} 哈希/长度校验失败，拒绝落盘`);
      }
      if (expectedSha && expectedSha !== meta.sha256) {
        throw new Error('声明的分段哈希与清单不一致');
      }
      const existing = this.store.readSegmentMeta(rid, index);
      if (existing && existing.sha256 === meta.sha256 && this.store.readSegmentBytes(rid, index)?.equals(bytes)) {
        if (!state.have.includes(index)) state.have = [...state.have, index].sort((a, b) => a - b);
        this.store.persist();
        return { duplicate: true, ready: state.ready, phase: state.phase, have: [...state.have] };
      }
      this.store.saveSegment(rid, index, bytes, meta, from);
      state.have = Array.from(new Set([...state.have, index])).sort((a, b) => a - b);
      state.corrupt = state.corrupt.filter((i) => i !== index);
      let ready = state.ready;
      if (state.have.length === state.manifest.segmentCount) {
        try {
          this.assembleAndSnapshot(state);
          state.ready = true;
          ready = true;
          if (state.phase !== 'enabled' && state.phase !== 'rolled-back') {
            state.phase = state.paused ? 'paused' : 'ready';
          }
          this.store.event({ kind: 'package-ready', releaseId: rid, version: state.targetVersion, from });
          this.log(`[${this.nodeId}] 发布 ${rid} 全部 ${state.manifest.segmentCount} 段收齐并校验通过，具备启用条件`);
        } catch (err) {
          state.ready = false;
          state.lastError = (err as Error).message;
          this.store.event({ kind: 'assemble-failed', releaseId: rid, error: (err as Error).message });
        }
      }
      state.updatedAt = nowIso();
      this.store.persist();
      this.store.event({
        kind: 'segment-received',
        releaseId: rid,
        index,
        size: meta.size,
        from,
        have: [...state.have],
        ready,
      });
      return { duplicate: false, ready, phase: state.phase, have: [...state.have] };
    });
  }

  /** 从源端拉取缺失（或指定）分段；只补缺失，已有且完好的段不重复下载 */
  async fetchFromSource(req: FetchSourceRequest): Promise<{ fetched: number[]; skipped: number[]; ready: boolean }> {
    const state = this.store.state.releases[req.releaseId];
    if (!state) throw new Error(`尚未指派发布 ${req.releaseId}`);
    const wanted = req.indexes ?? state.manifest.segments.map((s) => s.index);
    const fetched: number[] = [];
    const skipped: number[] = [];
    for (const index of wanted) {
      const meta = state.manifest.segments.find((s) => s.index === index);
      if (!meta) continue;
      const local = this.store.readSegmentMeta(req.releaseId, index);
      const localBytes = this.store.readSegmentBytes(req.releaseId, index);
      if (local && local.sha256 === meta.sha256 && localBytes && sha256(localBytes) === meta.sha256) {
        skipped.push(index);
        continue; // 续传只补缺失或损坏
      }
      const url = `${req.sourceBaseUrl.replace(/\/$/, '')}/segments/${index}`;
      const bytes = await this.httpGetBuffer(url);
      const result = await this.ingestSegment(req.releaseId, index, bytes, meta.sha256, `source:${req.sourceBaseUrl}`);
      if (!result.duplicate) fetched.push(index);
    }
    return { fetched, skipped, ready: !!this.store.state.releases[req.releaseId]?.ready };
  }

  private async httpGetBuffer(url: string): Promise<Buffer> {
    // 用 Node http 直接取字节，避免 JSON 客户端把分段当文本
    return await new Promise<Buffer>((resolve, reject) => {
      const u = new URL(url);
      const req = http.request(
        { hostname: u.hostname, port: u.port || 80, path: `${u.pathname}${u.search}`, method: 'GET' },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) reject(new Error(`源端返回 ${res.statusCode}: ${url}`));
            else resolve(Buffer.concat(chunks));
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  // ---------------------------------------------------------------- 节点间接力

  /**
   * 向一个对端推送一段。节点级出站互斥：
   * 同一时刻每个节点最多只有一个发往某个对端的传包任务，给日常校验留资源。
   */
  async relaySend(req: RelaySendRequest): Promise<RelaySendOutcome> {
    return await this.outboundMutex.run(async () => {
      this.outboundActive = true;
      try {
        const state = this.store.state.releases[req.releaseId];
        if (!state) throw new Error(`发布 ${req.releaseId} 未指派`);
        const meta = state.manifest.segments.find((s) => s.index === req.index);
        if (!meta) throw new Error(`分段 ${req.index} 不在清单中`);
        let bytes = this.store.readSegmentBytes(req.releaseId, req.index);
        if (!bytes) throw new Error(`本地没有分段 ${req.index}，无法外传`);
        if (bytes.length !== meta.size || sha256(bytes) !== meta.sha256) {
          // 外发前自检：损坏段不外发，标记后等待补传
          await this.stateMutex.run(async () => {
            const s = this.store.state.releases[req.releaseId];
            if (s && !s.corrupt.includes(req.index)) {
              s.corrupt.push(req.index);
              s.updatedAt = nowIso();
              this.store.persist();
            }
          });
          throw new Error(`分段 ${req.index} 本地校验损坏，拒绝外发`);
        }
        // 等速场景：每段固定传输一轮耗时（所有段等大、等速）
        if (this.transferDelayMs > 0) await sleep(this.transferDelayMs);
        const url = `${req.toBaseUrl.replace(/\/$/, '')}/agent/segments/${encodeURIComponent(req.releaseId)}/${req.index}`;
        const resp = await this.client.putRaw<{ ok: boolean; ready?: boolean; phase?: string; have?: number[]; error?: string }>(url, bytes, {
          'content-type': 'application/octet-stream',
          'x-release-id': req.releaseId,
          'x-segment-index': String(req.index),
          'x-segment-sha256': meta.sha256,
          'x-segment-size': String(meta.size),
        });
        const ok = resp.status >= 200 && resp.status < 300 && resp.json?.ok === true;
        this.store.event({
          kind: 'relay-send',
          releaseId: req.releaseId,
          index: req.index,
          to: req.toBaseUrl,
          status: resp.status,
          ok,
        });
        if (!ok) throw new Error(`对端接收失败 HTTP ${resp.status}: ${resp.text.slice(0, 200)}`);
        const receiver = resp.json as IngestSegmentResponseShape;
        return {
          from: this.nodeId,
          to: req.toBaseUrl,
          index: req.index,
          reason: 'missing',
          ok: true,
          sha256: meta.sha256,
          ready: !!receiver.ready,
          receiverStatus: resp.status,
        };
      } finally {
        this.outboundActive = false;
      }
    });
  }

  /** 供调度器使用：返回某发布各段的本地可用情况 */
  inventory(rid: string): { have: number[]; corrupt: number[]; ready: boolean } {
    const s = this.store.state.releases[rid];
    if (!s) return { have: [], corrupt: [], ready: false };
    return { have: [...s.have], corrupt: [...s.corrupt], ready: s.ready };
  }

  // ---------------------------------------------------------------- 决策：暂停/恢复/回退

  /**
   * 应用控制端决策（推送或断线重连后拉取补做）。同一节点的决定按 targetSeq 严格有序：
   *  - 已执行过：原样返回当时结果（重复送达保留原执行结果），不再改动状态；
   *  - 缺前序（乱序到达）：暂存 pending，不执行，等前序补齐后按序生效；
   *  - 前序到位：执行并把随后已暂存的连续决定一并按序执行。
   */
  async applyDecision(rec: DecisionRecord): Promise<ApplyDecisionResponse> {
    return await this.stateMutex.run(async () => {
      const state = this.store.state.releases[rec.releaseId];
      if (!state) throw new Error(`节点尚未收到发布 ${rec.releaseId}，无法应用决策 ${rec.seq}`);
      state.decisionLog ??= {};
      state.stagedDecisions ??= {};
      const dseq = rec.targetSeq ?? rec.seq;
      const log = state.decisionLog;

      const prior = log[String(rec.seq)];
      if (prior) {
        // 重复送达：保留原执行结果（含回退当时恢复的版本）
        return { ok: true, applied: true, alreadyApplied: true, outcome: prior, flushed: [], phase: state.phase, restoredVersion: prior.restoredVersion };
      }

      if (dseq <= state.lastDecisionSeq) {
        // 水位之前的重复/迟到投递：未记录则不执行，返回当前阶段，不倒退水位
        return { ok: true, applied: false, flushed: [], phase: state.phase };
      }

      if (dseq > state.lastDecisionSeq + 1) {
        // 乱序：缺前序，暂存待命；控制端据此保持 pending
        state.stagedDecisions[String(rec.seq)] = rec;
        this.store.persist();
        this.store.event({ kind: 'decision-staged', releaseId: rec.releaseId, seq: rec.seq, targetSeq: dseq, waitingFor: state.lastDecisionSeq + 1 });
        this.log(`[${this.nodeId}] 决策 #${rec.seq}(targetSeq=${dseq}) 乱序到达，暂存等待前序 ${state.lastDecisionSeq + 1}`);
        return { ok: true, applied: false, flushed: [], phase: state.phase };
      }

      // 前序连续：执行本条，并顺带把已暂存的连续后续决定按序执行
      const nowApply = (r: DecisionRecord): AppliedDecisionOutcome => this.executeDecision(state, r);
      const outcome = nowApply(rec);
      state.lastDecisionSeq = dseq;
      const flushed: AppliedDecisionOutcome[] = [];
      let cursor = state.lastDecisionSeq + 1;
      for (;;) {
        const next = Object.values(state.stagedDecisions)
          .filter((d) => (d.targetSeq ?? d.seq) === cursor)
          .sort((a, b) => a.seq - b.seq)[0];
        if (!next) break;
        delete state.stagedDecisions[String(next.seq)];
        flushed.push(nowApply(next));
        state.lastDecisionSeq = cursor;
        cursor += 1;
      }
      state.updatedAt = nowIso();
      this.store.persist();
      return {
        ok: true,
        applied: true,
        outcome,
        flushed,
        phase: state.phase,
        restoredVersion: outcome.restoredVersion,
      };
    });
  }

  /** 真正执行一条决策并持久化其执行结果；调用方已持有状态锁 */
  private executeDecision(state: NodeReleaseState, rec: DecisionRecord): AppliedDecisionOutcome {
    let restoredVersion: string | undefined;
    if (rec.type === 'pause') {
      if (!state.paused) state.phaseBeforePause = state.phase;
      state.paused = true;
      state.phase = 'paused';
      this.store.event({ kind: 'decision-pause', seq: rec.seq, reason: rec.reason });
      this.log(`[${this.nodeId}] 确认暂停决定 #${rec.seq}：收包继续，禁止切新版`);
    } else if (rec.type === 'resume') {
      state.paused = false;
      state.phase = this.resumedPhase(state);
      state.phaseBeforePause = undefined;
      this.store.event({ kind: 'decision-resume', seq: rec.seq });
      this.log(`[${this.nodeId}] 确认恢复决定 #${rec.seq}：允许逐台启用`);
    } else if (rec.type === 'rollback') {
      restoredVersion = this.performRollback(state, 'decision', rec.seq);
    }
    state.updatedAt = nowIso();
    const outcome: AppliedDecisionOutcome = {
      seq: rec.seq,
      type: rec.type,
      appliedAt: nowIso(),
      phase: state.phase,
      restoredVersion,
    };
    state.decisionLog ??= {};
    state.decisionLog[String(rec.seq)] = outcome;
    return outcome;
  }

  /** 恢复决定后的阶段：优先还原暂停前阶段（确实仍在目标版本上的已启用节点保持已启用），否则按收包/回退情况推导 */
  private resumedPhase(state: NodeReleaseState): NodePhase {
    if (state.phase === 'rolled-back') return 'rolled-back';
    const before = state.phaseBeforePause;
    if (before === 'rolled-back') return 'rolled-back';
    if (before === 'enabled' && state.effectiveVersion === state.targetVersion) return 'enabled';
    return state.ready ? 'ready' : 'collecting';
  }

  /**
   * 本地回退：只切换本地不可变快照指针到发布前版本，不依赖控制端/同伴/整包。
   * 返回恢复后的实际生效版本。
   */
  localRollback(rid?: string): { releaseId: string; restoredVersion: string; phase: NodeReleaseState['phase'] } {
    const targetRid = rid ?? Object.keys(this.store.state.releases).pop();
    if (!targetRid) throw new Error('没有可回退的发布');
    const state = this.store.state.releases[targetRid];
    if (!state) throw new Error(`未知发布 ${targetRid}`);
    const restoredVersion = this.performRollback(state, 'local', state.lastDecisionSeq);
    state.updatedAt = nowIso();
    this.store.persist();
    return { releaseId: targetRid, restoredVersion, phase: state.phase };
  }

  private performRollback(state: NodeReleaseState, source: 'decision' | 'local', seq: number): string {
    const previous = state.preReleaseVersion;
    if (!this.store.packExists(previous)) {
      // 极端情况下基线快照缺失：用内置基线重建（仍是本地操作，无需重写整包）
      this.store.writePackBytes(BASELINE_PACK.version, Buffer.from(JSON.stringify(BASELINE_PACK), 'utf8'));
    }
    const bytes = this.store.readPackBytes(previous);
    const pack = parsePack(bytes);
    this.store.state.activeVersion = pack.version;
    this.store.state.activePackSha256 = sha256(bytes);
    state.effectiveVersion = pack.version;
    state.paused = false;
    state.phase = 'rolled-back';
    state.rollbackSeq = seq;
    state.rollbackSource = source;
    this.store.event({
      kind: source === 'decision' ? 'decision-rollback' : 'local-rollback',
      releaseId: state.releaseId,
      seq,
      restoredVersion: pack.version,
    });
    this.log(`[${this.nodeId}] 回退完成：实际生效版本恢复为 ${pack.version}（来源=${source}）`);
    return pack.version;
  }

  // ---------------------------------------------------------------- 逐台启用切换

  /** 节点侧切换：条件=整包收齐校验通过且未处于已确认暂停 */
  async enableRelease(rid: string): Promise<{ effectiveVersion: string; phase: NodeReleaseState['phase'] }> {
    return await this.stateMutex.run(async () => {
      const state = this.store.state.releases[rid];
      if (!state) throw new Error(`未知发布 ${rid}`);
      if (state.phase === 'rolled-back') {
        // 回退后如需再次启用，必须有新的恢复/启用流程；这里允许运维重新发起启用（幂等场景除外）
      }
      if (!state.ready) {
        throw Object.assign(new Error(`尚未收齐：have=${state.have.length}/${state.manifest.segmentCount}`), {
          code: 'not-ready',
          have: state.have,
          total: state.manifest.segmentCount,
        });
      }
      if (state.paused) {
        throw Object.assign(new Error('暂停决定已确认，收到恢复决定前不能切换新版'), { code: 'paused' });
      }
      // 确保快照存在（正常在收齐时已写入）
      if (!this.store.packExists(state.targetVersion)) {
        this.assembleAndSnapshot(state);
      }
      const bytes = this.store.readPackBytes(state.targetVersion);
      const pack = parsePack(bytes, state.targetVersion);
      this.store.state.activeVersion = pack.version;
      this.store.state.activePackSha256 = sha256(bytes);
      state.effectiveVersion = pack.version;
      state.phase = 'enabled';
      state.updatedAt = nowIso();
      this.store.persist();
      this.store.event({ kind: 'enabled', releaseId: rid, version: pack.version });
      this.log(`[${this.nodeId}] 已切换到新版本 ${pack.version}`);
      return { effectiveVersion: pack.version, phase: state.phase };
    });
  }

  // ---------------------------------------------------------------- 校验入口

  validate(input: ValidateInput): ReturnType<typeof validateWithPack> {
    const pack = this.activePack();
    const rid = Object.values(this.store.state.releases).find((r) => r.targetVersion === pack.version)?.releaseId;
    return validateWithPack(pack, input, rid);
  }

  // ---------------------------------------------------------------- 控制端联动

  private async registerWithRetry(): Promise<void> {
    await this.registerOnce();
    this.registerTimer = setInterval(() => {
      void this.registerOnce();
    }, this.heartbeatIntervalMs * 2);
    this.registerTimer.unref?.();
  }

  async registerOnce(): Promise<boolean> {
    try {
      const resp = await this.client.postJson(`${this.opts.controlUrl}/api/nodes/register`, {
        nodeId: this.nodeId,
        baseUrl: this.baseUrl,
      } satisfies import('../shared/protocol').RegisterNodeRequest);
      if (resp.status === 200) {
        this.lastHeartbeatError = null;
        return true;
      }
      this.lastHeartbeatError = `注册失败 HTTP ${resp.status}`;
    } catch (err) {
      this.lastHeartbeatError = (err as Error).message;
    }
    return false;
  }

  /** 心跳：上报真实状态快照，并拉取漏收的决策（离线重连补做回退） */
  async heartbeatOnce(): Promise<void> {
    try {
      await this.registerOnce();
      const resp = await this.client.postJson(`${this.opts.controlUrl}/api/nodes/${encodeURIComponent(this.nodeId)}/heartbeat`, {
        baseUrl: this.baseUrl,
        snapshot: this.snapshot(),
      } satisfies import('../shared/protocol').HeartbeatRequest);
      if (resp.status !== 200) throw new Error(`heartbeat HTTP ${resp.status}`);
      this.lastHeartbeatError = null;
      await this.replayReceipts();
      await this.syncDecisions();
    } catch (err) {
      this.lastHeartbeatError = (err as Error).message;
    }
  }

  /** 从控制端拉取本节点尚未确认执行的决定，按 targetSeq 升序应用并逐条回执真实结果 */
  async syncDecisions(): Promise<void> {
    for (const rid of Object.keys(this.store.state.releases)) {
      const state = this.store.state.releases[rid];
      try {
        const resp = await this.client.get<{ decisions: DecisionRecord[] }>(
          `${this.opts.controlUrl}/api/releases/${encodeURIComponent(rid)}/decisions/pending?nodeId=${encodeURIComponent(this.nodeId)}&since=${state.lastDecisionSeq}`,
        );
        const decisions = resp.json?.decisions ?? [];
        for (const rec of decisions) {
          const result = await this.applyDecision(rec);
          for (const outcome of this.outcomesOf(result)) {
            await this.sendAck(rid, { seq: outcome.seq, applied: true, appliedAt: outcome.appliedAt, phase: outcome.phase, restoredVersion: outcome.restoredVersion });
          }
          if (!result.applied) {
            // 暂存/缺前序：如实回执为未执行，控制端保持 pending
            await this.sendAck(rid, { seq: rec.seq, applied: false, error: 'awaiting-previous-decision' });
          }
        }
      } catch {
        // 控制端不可达时静默保留本地状态；下次心跳/重连继续补做
      }
    }
  }

  /** 应用结果里实际执行过的决定（含顺带按序执行的暂存决定） */
  private outcomesOf(result: ApplyDecisionResponse): AppliedDecisionOutcome[] {
    const out: AppliedDecisionOutcome[] = [];
    if (result.outcome) out.push(result.outcome);
    for (const o of result.flushed) out.push(o);
    return out;
  }

  private async sendAck(rid: string, ack: Omit<AckDecisionRequest, 'nodeId'>): Promise<void> {
    await this.client.postJson(
      `${this.opts.controlUrl}/api/releases/${encodeURIComponent(rid)}/decisions/ack`,
      { ...ack, nodeId: this.nodeId } satisfies AckDecisionRequest,
    );
  }

  /**
   * 重启/重连后把本节点已真实执行、但控制端可能仍 pending 的决定逐条补回执，
   * 包括回退当时恢复的版本；已执行的回退只补回执、不重复执行。
   */
  async replayReceipts(): Promise<void> {
    for (const rid of Object.keys(this.store.state.releases)) {
      const state = this.store.state.releases[rid];
      const log = Object.values(state.decisionLog ?? {});
      if (log.length === 0) continue;
      try {
        for (const outcome of log.sort((a, b) => a.seq - b.seq)) {
          await this.sendAck(rid, {
            seq: outcome.seq,
            applied: true,
            appliedAt: outcome.appliedAt,
            phase: outcome.phase,
            restoredVersion: outcome.restoredVersion,
          });
        }
      } catch {
        // 控制端不可达：下次心跳重试
      }
    }
  }

  /** 测试/夹具手动驱动一次心跳同步 */
  async tick(): Promise<void> {
    await this.heartbeatOnce();
  }

  // ---------------------------------------------------------------- HTTP 路由

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, {
        ok: true,
        nodeId: this.nodeId,
        baseUrl: this.baseUrl,
        activeVersion: this.store.state.activeVersion,
        outboundActive: this.outboundActive,
        lastHeartbeatError: this.lastHeartbeatError,
        releases: Object.fromEntries(
          Object.entries(this.store.state.releases).map(([rid, s]) => [
            rid,
            { phase: s.phase, have: s.have.length, total: s.manifest.segmentCount, ready: s.ready, effectiveVersion: s.effectiveVersion, paused: s.paused },
          ]),
        ),
      });
      return;
    }

    if (method === 'GET' && path === '/agent/state') {
      sendJson(res, 200, { ok: true, snapshot: this.snapshot() });
      return;
    }

    let m: RegExpMatchArray | null;

    if (method === 'GET' && (m = path.match(/^\/agent\/releases\/([^/]+)\/state$/))) {
      const state = this.getRelease(decodeURIComponent(m[1]));
      if (!state) return sendError(res, 404, '发布状态不存在');
      sendJson(res, 200, { ok: true, state });
      return;
    }

    if (method === 'POST' && path === '/agent/releases/assign') {
      const dto = (await this.readJsonBody(req)) as AssignReleaseDto;
      const state = await this.assignRelease(dto);
      sendJson(res, 200, { ok: true, state });
      return;
    }

    // 同伴推送分段（原始字节）
    if ((method === 'PUT' || method === 'POST') && (m = path.match(/^\/agent\/segments\/([^/]+)\/(\d+)$/))) {
      const rid = decodeURIComponent(m[1]);
      const index = Number(m[2]);
      const bytes = await readRawBody(req);
      const result = await this.ingestSegment(rid, index, bytes, req.headers['x-segment-sha256'] as string | undefined, 'peer');
      sendJson(res, 200, { ok: true, releaseId: rid, index, sha256: sha256(bytes), ...result });
      return;
    }

    // 供对端拉取分段字节
    if (method === 'GET' && (m = path.match(/^\/agent\/segments\/([^/]+)\/(\d+)$/))) {
      const rid = decodeURIComponent(m[1]);
      const index = Number(m[2]);
      const meta = this.store.readSegmentMeta(rid, index);
      const bytes = this.store.readSegmentBytes(rid, index);
      if (!meta || !bytes) return sendError(res, 404, `分段 ${index} 不存在`);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-release-id': rid,
        'x-segment-index': String(index),
        'x-segment-sha256': meta.sha256,
        'x-segment-size': String(meta.size),
      });
      res.end(bytes);
      return;
    }

    if (method === 'POST' && path === '/agent/segments/fetch-source') {
      const body = (await this.readJsonBody(req)) as FetchSourceRequest;
      const result = await this.fetchFromSource(body);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && path === '/agent/relay/send') {
      const body = (await this.readJsonBody(req)) as RelaySendRequest;
      const outcome = await this.relaySend(body);
      sendJson(res, 200, { ...outcome, ok: true });
      return;
    }

    if (method === 'POST' && path === '/agent/decisions') {
      const rec = (await this.readJsonBody(req)) as DecisionRecord;
      const result = await this.applyDecision(rec);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && (m = path.match(/^\/agent\/releases\/([^/]+)\/enable$/))) {
      const rid = decodeURIComponent(m[1]);
      try {
        const result = await this.enableRelease(rid);
        sendJson(res, 200, { ok: true, releaseId: rid, ...result });
      } catch (err) {
        const e = err as Error & { code?: string };
        sendError(res, e.code === 'not-ready' ? 409 : e.code === 'paused' ? 409 : 500, e.message, { code: e.code });
      }
      return;
    }

    if (method === 'POST' && (m = path.match(/^\/agent\/releases\/([^/]+)\/local-rollback$/))) {
      const rid = decodeURIComponent(m[1]);
      const result = this.localRollback(rid);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && path === '/agent/validate') {
      const body = (await this.readJsonBody(req)) as ValidateRequest;
      if (!body || typeof body.input !== 'object' || body.input === null) {
        return sendError(res, 400, '请求体必须为 { "input": { ... } }');
      }
      sendJson(res, 200, { ok: true, ...this.validate(body.input) });
      return;
    }

    if (method === 'POST' && path === '/agent/heartbeat') {
      await this.heartbeatOnce();
      sendJson(res, 200, { ok: true, lastHeartbeatError: this.lastHeartbeatError });
      return;
    }

    sendError(res, 404, `未知节点路由: ${method} ${path}`);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const buf = await readRawBody(req);
    if (buf.length === 0) return {};
    return JSON.parse(buf.toString('utf8'));
  }
}

type IngestSegmentResponseShape = { ready?: boolean; phase?: string; have?: number[] };

function structuredCloneSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
