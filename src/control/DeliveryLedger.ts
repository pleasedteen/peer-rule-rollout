import { join } from 'node:path';
import { readJson, writeJsonAtomic, ensureDir, existsSync } from '../shared/persistence';
import { nowIso, newId } from '../shared/util';
import type {
  DeliveryCounts,
  DeliveryIndex,
  DeliveryOutcome,
  DeliveryReceipt,
  DeliveryRecord,
  DeliveryRoundIndexEntry,
  DeliveryRoundQuery,
  DeliveryRoundRecord,
  PlannedTransfer,
} from '../shared/types';

export interface ReserveTransfer {
  from: string;
  to: string;
  index: number;
  reason: PlannedTransfer['reason'];
}

export interface OutcomePatch {
  status: DeliveryOutcome;
  outcomeSource?: DeliveryRecord['outcomeSource'];
  duplicate?: boolean;
  ready?: boolean;
  sha256?: string;
  error?: string;
  receiptAt?: string;
}

export type ReceiptApplyResult = 'backfilled' | 'unchanged' | 'created' | 'ignored';

/** 接收端回执的落盘结果只可能是 new / duplicate */
export type PersistedOutcome = 'new' | 'duplicate';

export function emptyCounts(): DeliveryCounts {
  return { new: 0, duplicate: 0, failed: 0, pending: 0 };
}

export function countRecords(records: DeliveryRecord[]): DeliveryCounts {
  const counts = emptyCounts();
  for (const rec of records) counts[rec.status] += 1;
  return counts;
}

function targetKey(to: string, index: number): string {
  return `${to}#${index}`;
}

/**
 * 控制端“发布 + 轮次”交付台账。
 *
 * 持久化布局：
 *   <root>/<releaseId>/index.json            # 轮次摘要 + 每 (接收节点,分段) 的尝试计数
 *   <root>/<releaseId>/round-<n>.json        # 该轮全部交付记录（含待确认/补记）
 *   <root>/<releaseId>/round-<n>.json.bak?   # 无（原子写由 writeJsonAtomic 保证）
 *
 * 查询接口只读取目标轮的单个 round-<n>.json 文件，因此读取量只随目标轮记录量增长，
 * 与历史轮数、其他轮记录量无关；控制端台账已落盘，节点离线时仍可查询已确认结果。
 */
export class DeliveryLedger {
  private readonly indexCache = new Map<string, DeliveryIndex>();
  private readonly roundCache = new Map<string, DeliveryRoundRecord>();

  constructor(readonly root: string) {}

  private releaseDir(releaseId: string): string {
    return join(this.root, releaseId);
  }

  roundPath(releaseId: string, round: number): string {
    return join(this.releaseDir(releaseId), `round-${round}.json`);
  }

  indexPath(releaseId: string): string {
    return join(this.releaseDir(releaseId), 'index.json');
  }

  private loadIndex(releaseId: string): DeliveryIndex {
    const cached = this.indexCache.get(releaseId);
    if (cached) return cached;
    const stored = readJson<DeliveryIndex>(this.indexPath(releaseId));
    const idx: DeliveryIndex =
      stored && stored.releaseId === releaseId
        ? { ...stored, rounds: [...stored.rounds], attemptsByTarget: { ...stored.attemptsByTarget } }
        : { releaseId, rounds: [], attemptsByTarget: {}, updatedAt: nowIso() };
    this.indexCache.set(releaseId, idx);
    return idx;
  }

  private loadRound(releaseId: string, round: number): DeliveryRoundRecord | null {
    const key = `${releaseId}#${round}`;
    const cached = this.roundCache.get(key);
    if (cached) return cached;
    const stored = readJson<DeliveryRoundRecord>(this.roundPath(releaseId, round));
    if (!stored || stored.releaseId !== releaseId) return null;
    this.roundCache.set(key, stored);
    return stored;
  }

  private saveRound(rec: DeliveryRoundRecord, indexDirty: boolean): void {
    rec.updatedAt = nowIso();
    this.roundCache.set(`${rec.releaseId}#${rec.round}`, rec);
    ensureDir(this.releaseDir(rec.releaseId));
    writeJsonAtomic(this.roundPath(rec.releaseId, rec.round), rec);
    const idx = this.loadIndex(rec.releaseId);
    const entry: DeliveryRoundIndexEntry = {
      round: rec.round,
      total: rec.records.length,
      counts: countRecords(rec.records),
      updatedAt: rec.updatedAt,
    };
    const existing = idx.rounds.findIndex((r) => r.round === rec.round);
    if (existing >= 0) idx.rounds[existing] = entry;
    else idx.rounds.push(entry);
    idx.rounds.sort((a, b) => a.round - b.round);
    idx.updatedAt = nowIso();
    writeJsonAtomic(this.indexPath(rec.releaseId), idx);
    void indexDirty;
  }

  /**
   * 在发送前为一次交付预留记录（初始 pending）。
   * 同一 (接收节点, 分段) 的尝试序号单调递增：后续交付、重复命中、损坏补传各自成条。
   */
  reserve(releaseId: string, round: number, transfer: ReserveTransfer, startedAt = nowIso()): DeliveryRecord {
    const idx = this.loadIndex(releaseId);
    const key = targetKey(transfer.to, transfer.index);
    const attempt = (idx.attemptsByTarget[key] ?? 0) + 1;
    idx.attemptsByTarget[key] = attempt;
    const rec: DeliveryRecord = {
      deliveryId: newId(`dlv-r${round}-a${attempt}`),
      releaseId,
      round,
      attempt,
      from: transfer.from,
      to: transfer.to,
      index: transfer.index,
      reason: transfer.reason,
      status: 'pending',
      startedAt,
    };
    const roundRec = this.loadRound(releaseId, round) ?? {
      releaseId,
      round,
      records: [],
      updatedAt: nowIso(),
    };
    roundRec.records.push(rec);
    this.saveRound(roundRec, true);
    return rec;
  }

  /** 用调度方即时结果更新一条记录（不存在则忽略） */
  markOutcome(releaseId: string, round: number, deliveryId: string, patch: OutcomePatch): DeliveryRecord | null {
    const roundRec = this.loadRound(releaseId, round);
    if (!roundRec) return null;
    const rec = roundRec.records.find((r) => r.deliveryId === deliveryId);
    if (!rec) return null;
    // 已确认的结论保持不变：只有 pending 记录才会被改写。
    // 这样接收端回执先到、调度方随后才报超时（或反之）都不会把真实结论降级成待确认。
    if (rec.status !== 'pending') return rec;
    rec.status = patch.status;
    if (patch.outcomeSource) rec.outcomeSource = patch.outcomeSource;
    if (patch.duplicate !== undefined) rec.duplicate = patch.duplicate;
    if (patch.ready !== undefined) rec.ready = patch.ready;
    if (patch.sha256 !== undefined) rec.sha256 = patch.sha256;
    if (patch.error !== undefined) rec.error = patch.error;
    else if (patch.status === 'new' || patch.status === 'duplicate' || patch.status === 'failed') delete rec.error;
    if (patch.status === 'new' || patch.status === 'duplicate' || patch.status === 'failed') {
      rec.confirmedAt = nowIso();
      if (patch.receiptAt) rec.receiptAt = patch.receiptAt;
    }
    this.saveRound(roundRec, false);
    return rec;
  }

  /**
   * 接收端回执补记：只有仍为 pending 的记录才被改写（已确认的旧轮结论保持不变）。
   * 回执丢失期间记录保持 pending，节点/控制端任一或双方重启后，重连上报即可补记到原轮。
   */
  applyReceipt(receipt: DeliveryReceipt): { result: ReceiptApplyResult; record?: DeliveryRecord } {
    const releaseId = receipt.releaseId;
    const round = receipt.round;
    if (!Number.isInteger(round) || round <= 0) return { result: 'ignored' };
    let roundRec = this.loadRound(releaseId, round);
    let rec = roundRec?.records.find((r) => r.deliveryId === receipt.deliveryId);
    if (!rec) {
      // 控制端台账意外缺失该预留（例如异常退出且未落盘）时，按回执重建一条历史记录，
      // 尝试序号取自台账计数，仍补记到回执声明的原轮。
      const idx = this.loadIndex(releaseId);
      const key = targetKey(receipt.to, receipt.index);
      const attempt = (idx.attemptsByTarget[key] ?? 0) + 1;
      idx.attemptsByTarget[key] = attempt;
      rec = {
        deliveryId: receipt.deliveryId,
        releaseId,
        round,
        attempt,
        from: receipt.from,
        to: receipt.to,
        index: receipt.index,
        reason: 'missing',
        status: receipt.outcome as PersistedOutcome,
        outcomeSource: 'receiver-receipt',
        duplicate: receipt.outcome === 'duplicate',
        sha256: receipt.sha256,
        startedAt: receipt.persistedAt,
        confirmedAt: nowIso(),
        backfilledAt: nowIso(),
        receiptAt: receipt.persistedAt,
      };
      if (!roundRec) {
        roundRec = { releaseId, round, records: [], updatedAt: nowIso() };
      }
      roundRec.records.push(rec);
      this.saveRound(roundRec, true);
      return { result: 'created', record: rec };
    }
    if (rec.status !== 'pending') {
      // 已确认结论（new/duplicate/failed）保持不变，回执只用于对账
      return { result: 'unchanged', record: rec };
    }
    rec.status = receipt.outcome as PersistedOutcome;
    rec.outcomeSource = 'receiver-receipt';
    rec.duplicate = receipt.outcome === 'duplicate';
    rec.sha256 = receipt.sha256;
    rec.confirmedAt = nowIso();
    rec.backfilledAt = nowIso();
    rec.receiptAt = receipt.persistedAt;
    delete rec.error;
    this.saveRound(roundRec!, false);
    return { result: 'backfilled', record: rec };
  }

  /** 列出某发布各轮摘要（只读 index.json，用于运维总览） */
  listRounds(releaseId: string): DeliveryRoundIndexEntry[] {
    // 运维列表读取索引文件；该索引随轮次增长，条目为每轮摘要
    const stored = readJson<DeliveryIndex>(this.indexPath(releaseId));
    const idx = stored && stored.releaseId === releaseId ? stored : this.loadIndex(releaseId);
    return [...idx.rounds].sort((a, b) => a.round - b.round);
  }

  /**
   * 按发布 + 轮次查询交付结果。
   * 只读取目标轮的单个文件（round-<n>.json），读取量随目标轮记录量增长。
   */
  queryRound(releaseId: string, round: number): DeliveryRoundQuery | null {
    if (!Number.isInteger(round) || round <= 0) return null;
    const path = this.roundPath(releaseId, round);
    if (!existsSync(path)) return null;
    const stored = readJson<DeliveryRoundRecord>(path);
    if (!stored || stored.releaseId !== releaseId || stored.round !== round) return null;
    // 查询总是从磁盘读取，保证 read 计数反映实际读取量，不受内存缓存影响
    return {
      releaseId,
      round,
      counts: countRecords(stored.records),
      total: stored.records.length,
      records: stored.records,
      read: { files: [path], records: stored.records.length },
    };
  }
}
