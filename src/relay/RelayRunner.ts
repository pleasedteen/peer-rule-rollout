import { HttpClient } from '../shared/http';
import { sleep, nowIso } from '../shared/util';
import { planRound, type PlannerNodeState } from './planner';
import type { ExecutedTransfer, NodeReleaseState, RoundReport } from '../shared/types';
import type { ControlServer } from '../control/ControlServer';

export interface RunRoundOptions {
  /** 轮间节拍（毫秒），用于等速场景的可读 pacing；传输本身的等速延迟在节点侧 */
  roundGapMs?: number;
  onRound?: (report: RoundReport) => void;
}

export interface RunUntilResult {
  rounds: number;
  reports: RoundReport[];
  finalStates: Map<string, NodeReleaseState>;
}

/**
 * 接力轮次执行器：
 *  - 每轮先从各节点 HTTP 入口读取“已校验并落盘”的真实分段实况；
 *  - 纯函数规划本轮传输（节点间数据面，控制端只做调度）；
 *  - 每段调用发送节点的 /agent/relay/send，由发送节点把字节直推接收节点；
 *  - 一轮内不同发送者并发；同一发送者规划中至多一段（节点侧还有出站互斥兜底）。
 */
export class RelayRunner {
  private readonly client = new HttpClient(20_000);

  constructor(private readonly control: ControlServer, private readonly log: (line: string) => void = () => {}) {}

  /** 从节点实时状态构造规划输入 */
  async collectStates(rid: string): Promise<Map<string, NodeReleaseState>> {
    const detail = this.control.detail(rid);
    const states = new Map<string, NodeReleaseState>();
    await Promise.all(
      detail.release.batches.flatMap((b) => b.nodeIds).map(async (nodeId) => {
        const st = await this.control.fetchNodeState(nodeId, rid);
        if (st) states.set(nodeId, st);
        else {
          // 节点暂时不可达：用控制端最近心跳快照兜底（可能略旧）
          const reported = detail.release.reported[nodeId];
          if (reported) states.set(nodeId, reported);
          else throw new Error(`节点 ${nodeId} 状态不可用，无法规划轮次`);
        }
      }),
    );
    return states;
  }

  /**
   * 规划专用实况：只采用本轮可经 HTTP 读到的节点状态。
   * 不可达节点（进程停止/重启中）的旧库存不能算作“可用副本”，
   * 否则规划器会向死节点安排传输、或把本应 no-holder 的缺段误判为有副本。
   * 返回 live 状态表与不可达节点列表。
   */
  async collectLiveStates(rid: string): Promise<{ live: Map<string, NodeReleaseState>; unreachable: string[] }> {
    const detail = this.control.detail(rid);
    const allIds = detail.release.batches.flatMap((b) => b.nodeIds);
    const live = new Map<string, NodeReleaseState>();
    const unreachable: string[] = [];
    await Promise.all(
      allIds.map(async (nodeId) => {
        const st = await this.control.fetchNodeState(nodeId, rid);
        if (st) live.set(nodeId, st);
        else unreachable.push(nodeId);
      }),
    );
    return { live, unreachable };
  }

  async runRound(rid: string, round: number, opts: RunRoundOptions = {}): Promise<RoundReport> {
    const startedAt = Date.now();
    const { live: statesMap, unreachable } = await this.collectLiveStates(rid);
    const detail = this.control.detail(rid);
    const batchOrderOf = new Map<string, number>();
    for (const b of detail.release.batches) for (const n of b.nodeIds) batchOrderOf.set(n, b.order);

    if (unreachable.length > 0) {
      this.log(`[relay] 第 ${round} 轮：不可达节点 ${unreachable.join(',')}（其旧库存不计入可用副本）`);
    }
    const plannerStates: PlannerNodeState[] = [...statesMap.values()].map((s) => ({
      nodeId: s.nodeId,
      batchOrder: s.batchOrder ?? batchOrderOf.get(s.nodeId) ?? 99,
      have: s.have,
      corrupt: s.corrupt,
    }));
    const plan = planRound(detail.release.manifest, plannerStates);

    this.log(`[relay] 第 ${round} 轮规划：${plan.transfers.length} 段传输，${plan.unfulfillable.length} 个缺段无副本，${plan.deferred.length} 个需求顺延`);
    for (const t of plan.transfers) {
      this.log(`[relay]   ${t.from} → ${t.to} 段#${t.index}（${t.reason}）`);
    }
    for (const u of plan.unfulfillable) {
      this.log(`[relay]   等待补齐：${u.nodeId} 缺段#${u.index}，集群内暂无完好副本`);
    }

    const executed: ExecutedTransfer[] = await Promise.all(
      plan.transfers.map(async (t): Promise<ExecutedTransfer> => {
        const reg = this.control.store.registry.get(t.from);
        const toReg = this.control.store.registry.get(t.to);
        if (!reg || !toReg) {
          return { ...t, ok: false, error: '节点未注册' };
        }
        try {
          const resp = await this.client.request<{
            ok: boolean;
            receiver?: { ready?: boolean; phase?: string };
            error?: string;
          }>(`${reg.baseUrl}/agent/relay/send`, {
            method: 'POST',
            body: {
              toBaseUrl: toReg.baseUrl,
              releaseId: rid,
              index: t.index,
            },
            timeoutMs: 15_000,
          });
          if (resp.status !== 200 || !resp.json?.ok) {
            return { ...t, ok: false, error: `HTTP ${resp.status} ${resp.text.slice(0, 160)}` };
          }
          return { ...t, ok: true, ready: resp.json.receiver?.ready };
        } catch (err) {
          return { ...t, ok: false, error: (err as Error).message };
        }
      }),
    );

    const failed = executed.filter((e) => !e.ok);
    if (failed.length > 0) {
      for (const f of failed) this.log(`[relay]   传输失败 ${f.from}→${f.to} #${f.index}: ${f.error}`);
    }

    if (opts.roundGapMs) await sleep(opts.roundGapMs);
    const report: RoundReport = {
      round,
      planned: plan.transfers,
      executed,
      unfulfillable: plan.unfulfillable,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: nowIso(),
      elapsedMs: Date.now() - startedAt,
    };
    this.control.recordRound(rid, report);
    opts.onRound?.(report);
    return report;
  }

  /** 连续跑若干轮，或直到目标节点全部 ready */
  async runUntilReady(
    rid: string,
    opts: { maxRounds?: number; rounds?: number; roundGapMs?: number; targetNodeIds?: string[]; onRound?: (r: RoundReport) => void } = {},
  ): Promise<RunUntilResult> {
    const maxRounds = opts.rounds ?? opts.maxRounds ?? 6;
    const reports: RoundReport[] = [];
    let finalStates = await this.collectStates(rid);
    for (let r = 1; r <= maxRounds; r += 1) {
      const report = await this.runRound(rid, r, { roundGapMs: opts.roundGapMs, onRound: opts.onRound });
      reports.push(report);
      finalStates = await this.collectStates(rid);
      if (opts.targetNodeIds && opts.targetNodeIds.every((id) => finalStates.get(id)?.ready)) {
        break;
      }
      if (report.planned.length === 0) break; // 没有可安排的传输（可能都在等待副本）
    }
    return { rounds: reports.length, reports, finalStates };
  }
}
