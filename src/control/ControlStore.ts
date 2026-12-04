import { join } from 'node:path';
import type { DecisionRecord, RegisteredNode, ReleaseRecord } from '../shared/types';
import { readJson, writeJsonAtomic, ensureDir, appendJsonl, readJsonl, existsSync } from '../shared/persistence';
import { nowIso } from '../shared/util';

/** 控制端本地文件持久化：发布聚合 / 注册表 / 决策序列，全部原子落盘，重启可接续 */
export class ControlStore {
  readonly releasesDir: string;
  readonly decisionsDir: string;
  readonly registryPath: string;
  readonly eventsPath: string;
  readonly releases = new Map<string, ReleaseRecord>();
  readonly decisions = new Map<string, DecisionRecord[]>();
  readonly registry = new Map<string, RegisteredNode>();

  constructor(readonly dataDir: string) {
    this.releasesDir = join(dataDir, 'releases');
    this.decisionsDir = join(dataDir, 'decisions');
    this.registryPath = join(dataDir, 'registry.json');
    this.eventsPath = join(dataDir, 'control-events.jsonl');
    ensureDir(this.releasesDir);
    ensureDir(this.decisionsDir);
    this.load();
  }

  private load(): void {
    if (existsSync(this.registryPath)) {
      const reg = readJson<Record<string, RegisteredNode>>(this.registryPath) ?? {};
      for (const [id, node] of Object.entries(reg)) this.registry.set(id, node);
    }
    for (const file of readDirSafe(this.releasesDir).filter((f) => f.endsWith('.json'))) {
      const rec = readJson<ReleaseRecord>(file);
      if (rec) this.releases.set(rec.releaseId, rec);
    }
    for (const file of readDirSafe(this.decisionsDir).filter((f) => f.endsWith('.json'))) {
      const list = readJson<DecisionRecord[]>(file) ?? [];
      if (list.length > 0) this.decisions.set(list[0].releaseId, list);
    }
  }

  saveRelease(rec: ReleaseRecord): void {
    this.releases.set(rec.releaseId, rec);
    writeJsonAtomic(join(this.releasesDir, `${rec.releaseId}.json`), rec);
  }

  saveDecisions(rid: string, list: DecisionRecord[]): void {
    this.decisions.set(rid, list);
    writeJsonAtomic(join(this.decisionsDir, `${rid}.json`), list);
  }

  saveRegistry(): void {
    writeJsonAtomic(this.registryPath, Object.fromEntries(this.registry));
  }

  event(record: Record<string, unknown>): void {
    appendJsonl(this.eventsPath, { at: nowIso(), ...record });
  }

  nextSeq(rid: string): number {
    const list = this.decisions.get(rid) ?? [];
    return list.reduce((max, d) => Math.max(max, d.seq), 0) + 1;
  }

  /** 同一目标节点专属的下发序号：严格递增，节点据此判定乱序与缺前序 */
  nextTargetSeq(rid: string, nodeId: string): number {
    const list = this.decisions.get(rid) ?? [];
    return list.reduce((max, d) => (d.targetNodeId === nodeId ? Math.max(max, d.targetSeq ?? d.seq) : max), 0) + 1;
  }

  appendDecision(rec: DecisionRecord): void {
    const list = this.decisions.get(rec.releaseId) ?? [];
    list.push(rec);
    this.saveDecisions(rec.releaseId, list);
    this.event({ kind: 'decision', seq: rec.seq, type: rec.type, target: rec.targetNodeId, releaseId: rec.releaseId });
  }

  /** 控制端事件日志（重启后仍可审计） */
  readEvents(): unknown[] {
    return readJsonl(this.eventsPath);
  }
}

function readDirSafe(dir: string): string[] {
  try {
    // 延迟引入避免顶层 fs 噪音
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}
