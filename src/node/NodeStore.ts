import type { Manifest, RulePack, SegmentMeta } from '../shared/types';
import { chunkBuffer, sha256, nowIso } from '../shared/util';
import { writeJsonAtomic, readJson, ensureDir, writeFileAtomic, existsSync, readFileSync, renameSync, appendJsonl, readJsonl } from '../shared/persistence';
import { join } from 'node:path';

export interface BuiltPackage {
  packBytes: Buffer;
  manifest: Manifest;
}

/** 规则包序列化：与夹具 padding 长度计算保持一致（紧凑 JSON、按对象键插入顺序） */
export function serializePack(pack: RulePack): Buffer {
  return Buffer.from(JSON.stringify(pack), 'utf8');
}

/** 把规则包切成带哈希清单的分段包 */
export function buildReleasePackage(releaseId: string, pack: RulePack, segmentSize: number): BuiltPackage {
  const packBytes = serializePack(pack);
  const chunks = chunkBuffer(packBytes, segmentSize);
  const segments: SegmentMeta[] = chunks.map((buf, index) => ({
    index,
    size: buf.length,
    sha256: sha256(buf),
  }));
  const manifest: Manifest = {
    releaseId,
    version: pack.version,
    packSha256: sha256(packBytes),
    segmentSize,
    segmentCount: segments.length,
    segments,
    createdAt: nowIso(),
  };
  return { packBytes, manifest };
}

/** 按清单顺序拼回整包并校验；返回包字节 */
export function assemblePackage(manifest: Manifest, buffers: Map<number, Buffer>): Buffer {
  const ordered: Buffer[] = [];
  for (const meta of manifest.segments) {
    const buf = buffers.get(meta.index);
    if (!buf) throw new Error(`缺少分段 ${meta.index}`);
    if (buf.length !== meta.size || sha256(buf) !== meta.sha256) {
      throw new Error(`分段 ${meta.index} 校验失败`);
    }
    ordered.push(buf);
  }
  const all = Buffer.concat(ordered);
  if (all.length !== manifest.segments.reduce((s, m) => s + m.size, 0)) {
    throw new Error('分段总长度与清单不符');
  }
  if (sha256(all) !== manifest.packSha256) throw new Error('整包 sha256 校验失败');
  return all;
}

/** 解析并基本校验规则包 */
export function parsePack(bytes: Buffer, expectedVersion?: string): RulePack {
  const pack = JSON.parse(bytes.toString('utf8')) as RulePack;
  if (pack.format !== 'park-access-rules/v1') throw new Error('未知规则包格式');
  if (!Array.isArray(pack.rules)) throw new Error('规则包缺少 rules 数组');
  if (expectedVersion && pack.version !== expectedVersion) {
    throw new Error(`规则包版本不符: 期望 ${expectedVersion}，实际 ${pack.version}`);
  }
  return pack;
}

export function safeVersion(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]/g, '_');
}

export const NODE_STATE_FILE = 'state.json';
export const NODE_CONFIG_FILE = 'node.json';
export const NODE_EVENTS_FILE = 'events.jsonl';
export const NODE_RECEIPTS_FILE = 'receipts.jsonl';

export interface NodePersistedState {
  nodeId: string;
  activeVersion: string;
  activePackSha256: string;
  releases: Record<string, import('../shared/types').NodeReleaseState>;
}

export interface NodeConfig {
  nodeId: string;
  controlUrl: string;
  createdAt: string;
}

/** 节点本地文件存储：状态原子落盘、分段不可变 + 元数据、规则包快照 */
export class NodeStore {
  readonly root: string;
  readonly segmentsRoot: string;
  readonly packsRoot: string;
  readonly quarantineRoot: string;
  readonly eventsPath: string;
  readonly receiptsPath: string;
  config: NodeConfig;
  state: NodePersistedState;

  constructor(readonly dataDir: string, nodeId: string, controlUrl: string) {
    this.root = dataDir;
    this.segmentsRoot = join(dataDir, 'segments');
    this.packsRoot = join(dataDir, 'packs');
    this.quarantineRoot = join(dataDir, 'quarantine');
    this.eventsPath = join(dataDir, NODE_EVENTS_FILE);
    this.receiptsPath = join(dataDir, NODE_RECEIPTS_FILE);
    ensureDir(this.segmentsRoot);
    ensureDir(this.packsRoot);
    ensureDir(this.quarantineRoot);
    const configPath = join(dataDir, NODE_CONFIG_FILE);
    const existingConfig = readJson<NodeConfig>(configPath);
    this.config = existingConfig ?? { nodeId, controlUrl, createdAt: nowIso() };
    // 允许启动参数覆盖 controlUrl（同一数据目录重启时指向新控制端端口也能接续）
    this.config.controlUrl = controlUrl;
    writeJsonAtomic(configPath, this.config);
    const statePath = join(dataDir, NODE_STATE_FILE);
    this.state = readJson<NodePersistedState>(statePath) ?? {
      nodeId,
      activeVersion: '',
      activePackSha256: '',
      releases: {},
    };
    if (!this.state.nodeId) this.state.nodeId = nodeId;
  }

  persist(): void {
    writeJsonAtomic(join(this.root, NODE_STATE_FILE), this.state);
  }

  event(record: Record<string, unknown>): void {
    appendJsonl(this.eventsPath, { at: nowIso(), ...record });
  }

  /** 落盘回执：接收端成功落盘后立即写入；供重连后上报控制端补记原轮 */
  appendReceipt(receipt: import('../shared/types').DeliveryReceipt): void {
    appendJsonl(this.receiptsPath, receipt);
  }

  /** 读取全部落盘回执（JSONL，按追加顺序） */
  readReceipts(): import('../shared/types').DeliveryReceipt[] {
    return readJsonl<import('../shared/types').DeliveryReceipt>(this.receiptsPath);
  }

  /** 重写回执文件（已同步标记更新用，原子替换） */
  rewriteReceipts(receipts: import('../shared/types').DeliveryReceipt[]): void {
    writeFileAtomic(
      this.receiptsPath,
      receipts.map((r) => JSON.stringify(r)).join('\n') + (receipts.length > 0 ? '\n' : ''),
    );
  }

  packPath(version: string): string {
    return join(this.packsRoot, `${safeVersion(version)}.pack.json`);
  }

  savePackSnapshot(pack: RulePack): string {
    const bytes = serializePack(pack);
    const path = this.packPath(pack.version);
    if (!existsSync(path)) writeFileAtomic(path, bytes);
    return path;
  }

  writePackBytes(version: string, bytes: Buffer): void {
    writeFileAtomic(this.packPath(version), bytes);
  }

  readPackBytes(version: string): Buffer {
    return readFileSync(this.packPath(version));
  }

  packExists(version: string): boolean {
    return existsSync(this.packPath(version));
  }

  segmentDir(releaseId: string): string {
    return join(this.segmentsRoot, safeVersion(releaseId));
  }

  segmentBinPath(releaseId: string, index: number): string {
    return join(this.segmentDir(releaseId), `seg-${index}.bin`);
  }

  segmentMetaPath(releaseId: string, index: number): string {
    return join(this.segmentDir(releaseId), `seg-${index}.meta.json`);
  }

  saveSegment(releaseId: string, index: number, bytes: Buffer, meta: SegmentMeta, from: string): void {
    ensureDir(this.segmentDir(releaseId));
    writeFileAtomic(this.segmentBinPath(releaseId, index), bytes);
    writeJsonAtomic(this.segmentMetaPath(releaseId, index), { ...meta, receivedAt: nowIso(), from });
  }

  readSegmentMeta(releaseId: string, index: number): (SegmentMeta & { receivedAt?: string; from?: string }) | null {
    return readJson(this.segmentMetaPath(releaseId, index));
  }

  readSegmentBytes(releaseId: string, index: number): Buffer | null {
    const path = this.segmentBinPath(releaseId, index);
    if (!existsSync(path)) return null;
    return readFileSync(path);
  }

  /**
   * 启动/发送前巡检：逐段核对大小与 sha256；
   * 损坏段移入 quarantine 并返回损坏下标（续传只补这些 + 真正缺失的段）。
   */
  verifySegments(manifest: Manifest): { good: number[]; corrupt: number[] } {
    const good: number[] = [];
    const corrupt: number[] = [];
    for (const meta of manifest.segments) {
      const binPath = this.segmentBinPath(manifest.releaseId, meta.index);
      if (!existsSync(binPath)) continue;
      const bytes = readFileSync(binPath);
      const ok = bytes.length === meta.size && sha256(bytes) === meta.sha256;
      if (ok) {
        good.push(meta.index);
      } else {
        corrupt.push(meta.index);
        ensureDir(join(this.quarantineRoot, safeVersion(manifest.releaseId)));
        const qPath = join(this.quarantineRoot, safeVersion(manifest.releaseId), `seg-${meta.index}-${Date.now()}.bin`);
        try {
          renameSync(binPath, qPath);
        } catch {
          writeFileAtomic(qPath, bytes);
        }
      }
    }
    return { good, corrupt };
  }
}
