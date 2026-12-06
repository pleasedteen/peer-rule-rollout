import type { ControlServer } from '../control/ControlServer';
import { RelayRunner } from './RelayRunner';
import type { RoundReport } from '../shared/types';

export interface RelaySupervisorOptions {
  /** 后台轮询节拍（毫秒） */
  intervalMs?: number;
  log?: (line: string) => void;
}

/**
 * 控制端内置的自动接力调度器：
 *  - 对所有 `release.relayAuto === true` 的发布，按固定节拍自动跑接力轮次；
 *  - 每发布一把轮次号水位（续接控制端持久化的 relayStatus.round，重启后不回退）；
 *  - 同一发布同一时刻只允许一轮（节拍重叠时跳过），避免规划/传输叠加；
 *  - 开关状态持久化在 ReleaseRecord 上：控制端进程重启后自动重新武装，
 *    沿用原发布与节点已验分段，只规划缺失/损坏段。
 *
 * 调度器只做“拉实况 → 规划 → 驱动发送节点直推”，分段字节始终走节点间数据面。
 */
export class RelaySupervisor {
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<string>();
  private readonly nextRound = new Map<string, number>();
  private readonly runner: RelayRunner;
  private readonly intervalMs: number;
  private readonly log: (line: string) => void;

  constructor(private readonly control: ControlServer, options: RelaySupervisorOptions = {}) {
    this.runner = new RelayRunner(control, options.log ?? (() => {}));
    this.intervalMs = options.intervalMs ?? 300;
    this.log = options.log ?? (() => {});
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  /** 武装某发布的自动接力（持久化开关；下一节拍/立即跑一轮） */
  arm(rid: string, intervalMs?: number): void {
    const rec = this.control.requireRelease(rid);
    rec.relayAuto = true;
    if (typeof intervalMs === 'number' && intervalMs > 0) rec.relayIntervalMs = intervalMs;
    this.control.store.saveRelease(rec);
    this.log(`[relay-auto] 发布 ${rid} 已武装自动接力（节拍 ${this.intervalMs}ms）`);
    void this.runOnce(rid);
  }

  /** 解除武装（已在途的一轮会跑完；不再自动开新轮） */
  disarm(rid: string): void {
    const rec = this.control.requireRelease(rid);
    rec.relayAuto = false;
    this.control.store.saveRelease(rec);
    this.log(`[relay-auto] 发布 ${rid} 已解除自动接力`);
  }

  isArmed(rid: string): boolean {
    return !!this.control.store.releases.get(rid)?.relayAuto;
  }

  /**
   * 跑一轮（手动 HTTP 触发与后台节拍共用同一把轮次水位和在途锁）。
   * 已有同发布轮次在跑时返回 null。
   */
  async runOnce(rid: string): Promise<RoundReport | null> {
    if (this.inFlight.has(rid)) return null;
    this.inFlight.add(rid);
    try {
      const rec = this.control.requireRelease(rid);
      const persistedRound = rec.relayStatus?.round ?? 0;
      const round = Math.max(this.nextRound.get(rid) ?? 0, persistedRound) + 1;
      this.nextRound.set(rid, round);
      return await this.runner.runRound(rid, round);
    } catch (err) {
      this.log(`[relay-auto] 发布 ${rid} 自动轮次失败: ${(err as Error).message}`);
      return null;
    } finally {
      this.inFlight.delete(rid);
    }
  }

  private async tick(): Promise<void> {
    const armed = [...this.control.store.releases.values()].filter((r) => r.relayAuto).map((r) => r.releaseId);
    for (const rid of armed) {
      // 顺序执行各发布轮次；单发布场景下等价于周期轮询
      await this.runOnce(rid);
    }
  }
}
