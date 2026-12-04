import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlServer } from '../control/ControlServer';
import { NodeAgent } from '../node/NodeAgent';
import { SourceServer } from '../source/SourceServer';
import { RelayRunner } from '../relay/RelayRunner';
import { HttpClient } from '../shared/http';
import { pickFreePort, sleep } from '../shared/util';
import type { BatchSpec, DeliveryRecord, DeliveryRoundQuery, ExecutedTransfer, RulePack, ValidateInput, ValidateResult, RoundReport } from '../shared/types';
import type { DecisionRequest, SubmitReleaseDto } from '../shared/protocol';

export interface HarnessNode {
  id: string;
  agent: NodeAgent;
  dataDir: string;
}

export interface HarnessOptions {
  nodeIds: string[];
  dataRoot?: string;
  transferDelayMs?: number;
  heartbeatIntervalMs?: number;
  autoHeartbeat?: boolean;
  quiet?: boolean;
}

export interface SubmitResult {
  releaseId: string;
  version: string;
  detail: ReturnType<ControlServer['detail']>;
  assignments: { nodeId: string; ok: boolean; error?: string }[];
}

/**
 * 本地集群夹具：控制端 + 若干节点 Agent + 可选规则源，全部是 127.0.0.1 真实 HTTP 服务，
 * 各自使用独立文件持久化目录；支持停节点/重启、损坏落盘分段、断源/恢复、控制端重启。
 */
export class ClusterHarness {
  readonly root: string;
  readonly controlDataDir: string;
  control!: ControlServer;
  readonly controlPort: number;
  readonly nodes = new Map<string, HarnessNode>();
  readonly sources: SourceServer[] = [];
  readonly http = new HttpClient(10_000);
  readonly logs: string[] = [];
  private readonly transferDelayMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly autoHeartbeat: boolean;
  private readonly quiet: boolean;

  private constructor(root: string, controlPort: number, opts: Required<Pick<HarnessOptions, 'transferDelayMs' | 'heartbeatIntervalMs' | 'autoHeartbeat' | 'quiet'>>) {
    this.root = root;
    this.controlPort = controlPort;
    this.controlDataDir = join(root, 'control');
    this.transferDelayMs = opts.transferDelayMs;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs;
    this.autoHeartbeat = opts.autoHeartbeat;
    this.quiet = opts.quiet;
  }

  static async create(options: HarnessOptions): Promise<ClusterHarness> {
    const root = options.dataRoot ?? mkdtempSync(join(tmpdir(), 'park-relay-'));
    const controlPort = await pickFreePort();
    const harness = new ClusterHarness(root, controlPort, {
      transferDelayMs: options.transferDelayMs ?? 0,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 200,
      autoHeartbeat: options.autoHeartbeat ?? true,
      quiet: options.quiet ?? false,
    });
    harness.control = new ControlServer({ dataDir: harness.controlDataDir, port: controlPort, log: harness.logLine });
    await harness.control.start();
    for (const id of options.nodeIds) {
      await harness.startNode(id);
    }
    await harness.waitForRegistry(options.nodeIds, 5000);
    return harness;
  }

  logLine = (line: string): void => {
    this.logs.push(line);
    if (!this.quiet) console.log(line);
  };

  get runner(): RelayRunner {
    return new RelayRunner(this.control, this.logLine);
  }

  node(id: string): HarnessNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`集群中没有节点 ${id}`);
    return n;
  }

  baseUrlOf(id: string): string {
    return this.node(id).agent.baseUrl;
  }

  async startNode(id: string): Promise<HarnessNode> {
    const dataDir = join(this.root, 'nodes', id);
    const agent = new NodeAgent({
      nodeId: id,
      dataDir,
      controlUrl: this.control.baseUrl,
      port: 0,
      transferDelayMs: this.transferDelayMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      autoHeartbeat: this.autoHeartbeat,
      log: this.logLine,
    });
    await agent.start();
    const hn: HarnessNode = { id, agent, dataDir };
    this.nodes.set(id, hn);
    if (this.autoHeartbeat) await this.waitForRegistry([id], 3000);
    return hn;
  }

  async stopNode(id: string): Promise<void> {
    const n = this.node(id);
    await n.agent.close();
    this.nodes.delete(id);
    this.logLine(`[harness] 节点 ${id} 已停止（数据保留于 ${n.dataDir}）`);
  }

  /** 用同一持久化目录重启节点（新 HTTP 端口，重新注册后接续同一次发布） */
  async restartNode(id: string): Promise<HarnessNode> {
    const old = this.nodes.get(id);
    const dataDir = old?.dataDir ?? join(this.root, 'nodes', id);
    if (old) await old.agent.close();
    this.nodes.delete(id);
    const agent = new NodeAgent({
      nodeId: id,
      dataDir,
      controlUrl: this.control.baseUrl,
      port: 0,
      transferDelayMs: this.transferDelayMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      autoHeartbeat: this.autoHeartbeat,
      log: this.logLine,
    });
    await agent.start();
    const hn = { id, agent, dataDir };
    this.nodes.set(id, hn);
    if (this.autoHeartbeat) await this.waitForRegistry([id], 3000);
    // 重启后立即同步决策与心跳，缩短测试等待
    await agent.tick().catch(() => {});
    this.logLine(`[harness] 节点 ${id} 已用原数据目录重启 @ ${agent.baseUrl}`);
    return hn;
  }

  async restartControl(): Promise<void> {
    await this.control.close();
    this.control = new ControlServer({ dataDir: this.controlDataDir, port: this.controlPort, log: this.logLine });
    await this.control.start();
    // 节点下一次心跳会重新注册；立即驱动一次
    for (const n of this.nodes.values()) await n.agent.tick().catch(() => {});
    await this.waitForRegistry([...this.nodes.keys()], 5000);
    this.logLine('[harness] 控制端已用原数据目录重启，发布与决策日志已恢复');
  }

  async startSource(pack: RulePack, segmentSize: number, releaseId?: string): Promise<SourceServer> {
    const source = new SourceServer({ pack, segmentSize, releaseId, port: 0, log: this.logLine });
    await source.start();
    this.sources.push(source);
    return source;
  }

  async submit(pack: RulePack, segmentSize: number, batches: BatchSpec[], extra: Partial<SubmitReleaseDto> = {}): Promise<SubmitResult> {
    const dto: SubmitReleaseDto = { version: pack.version, pack, segmentSize, batches, ...extra };
    const result = await this.control.submitRelease(dto);
    // 等待指派推送完成后的状态可见
    await sleep(20);
    return {
      releaseId: result.release.releaseId,
      version: result.release.version,
      detail: this.control.detail(result.release.releaseId),
      assignments: result.assignments,
    };
  }

  async assignToSourcePrefetch(nodeId: string, source: SourceServer, rid: string, indexes?: number[]): Promise<{ fetched: number[]; skipped: number[]; ready: boolean }> {
    const resp = await this.http.postJson<{ ok: boolean; fetched: number[]; skipped: number[]; ready: boolean }>(
      `${this.baseUrlOf(nodeId)}/agent/segments/fetch-source`,
      {
        sourceBaseUrl: source.baseUrl,
        releaseId: rid,
        indexes,
      },
    );
    if (resp.status !== 200 || !resp.json?.ok) throw new Error(`节点 ${nodeId} 源端预取失败: ${resp.status} ${resp.text}`);
    return { fetched: resp.json.fetched, skipped: resp.json.skipped, ready: resp.json.ready };
  }

  async validateNode(nodeId: string, input: ValidateInput): Promise<ValidateResult> {
    const resp = await this.http.postJson<ValidateResult & { ok: boolean }>(`${this.baseUrlOf(nodeId)}/agent/validate`, { input });
    if (resp.status !== 200 || !resp.json) throw new Error(`节点 ${nodeId} 校验入口失败: ${resp.status} ${resp.text}`);
    const { ok: _ok, ...result } = resp.json as ValidateResult & { ok: boolean };
    return result;
  }

  async enableNode(rid: string, nodeId: string) {
    return await this.control.enableNode(rid, nodeId);
  }

  async decision(rid: string, req: DecisionRequest) {
    return await this.control.createDecision(rid, req);
  }

  async nodeState(nodeId: string, rid: string) {
    const st = await this.control.fetchNodeState(nodeId, rid);
    if (!st) throw new Error(`无法读取节点 ${nodeId} 状态`);
    return st;
  }

  async runRounds(rid: string, n: number, roundGapMs = 5): Promise<RoundReport[]> {
    const reports: RoundReport[] = [];
    for (let r = 1; r <= n; r += 1) {
      const report = await this.runner.runRound(rid, r, { roundGapMs });
      reports.push(report);
    }
    return reports;
  }

  /** 按发布 + 轮次查询交付结果（走控制端 HTTP，便于验证真实读取路径） */
  async queryRound(rid: string, round: number): Promise<DeliveryRoundQuery> {
    const resp = await this.http.get<{ ok: boolean; query?: DeliveryRoundQuery; error?: string }>(
      `${this.control.baseUrl}/api/releases/${encodeURIComponent(rid)}/rounds/${round}`,
    );
    if (resp.status !== 200 || !resp.json?.query) throw new Error(`轮次查询失败: ${resp.status} ${resp.text.slice(0, 200)}`);
    return resp.json.query;
  }

  /** 节点上报未同步回执（模拟重连后补记原轮） */
  async syncReceipts(nodeId: string): Promise<{ accepted: number; backfilled: number }> {
    return await this.node(nodeId).agent.syncReceipts();
  }

  /** 同一段的一次后续交付（重复命中 / 损坏补传重放），单独成条记录 */
  async redeliver(
    rid: string,
    body: { from: string; to: string; index: number; round?: number; reason?: 'missing' | 'corrupt' | 'replay'; simulateReceiptLoss?: boolean },
  ): Promise<{ round: number; record?: DeliveryRecord; executed: ExecutedTransfer }> {
    const resp = await this.http.postJson<{ ok: boolean; round: number; record?: DeliveryRecord; executed: ExecutedTransfer; error?: string }>(
      `${this.control.baseUrl}/api/releases/${encodeURIComponent(rid)}/redeliver`,
      body,
    );
    if (resp.status !== 200 || !resp.json?.ok) throw new Error(`后续交付失败: ${resp.status} ${resp.text.slice(0, 200)}`);
    const { ok: _ok, ...rest } = resp.json;
    return rest;
  }

  /** 直接破坏某节点已落盘分段的一个字节（模拟磁盘损坏），需重启巡检才能发现 */  corruptSegmentFile(nodeId: string, rid: string, index: number): string {
    const path = join(this.node(nodeId).dataDir, 'segments', rid, `seg-${index}.bin`);
    if (!existsSync(path)) throw new Error(`分段文件不存在: ${path}`);
    const buf = readFileSync(path);
    buf[0] = buf[0] === 0xff ? 0x00 : 0xff;
    writeFileSync(path, buf);
    this.logLine(`[fault] 已损坏 ${nodeId} 的 ${rid} 段#${index} 落盘字节: ${path}`);
    return path;
  }

  segmentFilePath(nodeId: string, rid: string, index: number): string {
    return join(this.node(nodeId).dataDir, 'segments', rid, `seg-${index}.bin`);
  }

  async waitForRegistry(nodeIds: string[], timeoutMs = 5000): Promise<void> {    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const reg = this.control.store.registry;
      if (nodeIds.every((id) => reg.has(id))) return;
      await sleep(20);
    }
    const missing = nodeIds.filter((id) => !this.control.store.registry.has(id));
    throw new Error(`等待节点注册超时，缺失: ${missing.join(',')}`);
  }

  async waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await sleep(25);
    }
    throw new Error(`等待条件超时: ${label}`);
  }

  async closeAll(): Promise<void> {
    for (const s of this.sources) await s.close().catch(() => {});
    for (const n of this.nodes.values()) await n.agent.close().catch(() => {});
    await this.control.close().catch(() => {});
  }
}
